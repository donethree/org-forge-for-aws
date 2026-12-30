import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3ServiceException, type S3Client } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { createPortalCheckpointStore, type PortalCheckpointTrust } from '../lib/portal/checkpoint-store.js';

const installation = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'eu-west-1', organizationName: 'example' } as const;
const bucket = 'org-forge-artifacts-example-367cf13ced14';
const key = 'org-forge/portal/ownership/v1/org-forge:111111111111:o-example123.json';
const scope = { ...installation, bucket, key };
const owner = { Bucket: bucket, ExpectedBucketOwner: installation.orgInfraAccountId };
const object = { ...owner, Key: key };
const metadata = { httpStatusCode: 200 };
const stackId = 'arn:aws:cloudformation:eu-west-1:222222222222:stack/OrgForgePortal/test-id';
const changeSetId = 'arn:aws:cloudformation:eu-west-1:222222222222:changeSet/portal-initial/test-change-id';
const initialEvidence = { approvedRevision: 'a'.repeat(40), templateSha256: 'b'.repeat(64), requestSha256: 'c'.repeat(64),
  changeSetName: 'portal-initial', createClientToken: 'portal-create-initial', executeClientRequestToken: 'portal-execute-initial' };
const begin = { kind: 'begin-create', slot: 'regional', intent: initialEvidence } as const;
const record = { kind: 'record-create', slot: 'regional', stackId, changeSetId } as const;
const promote = { kind: 'promote-create', slot: 'regional', stackId, changeSetId } as const;

const checksum = (body: Buffer) => createHash('sha256').update(body).digest('base64');
function failure(code: number, name: string, retryMetadata: { attempts?: number; totalRetryDelay?: number } = {}) {
  return new S3ServiceException({ $fault: 'client', name, $metadata: { httpStatusCode: code, ...retryMetadata }, message: 'private SDK details' });
}

type Command = GetBucketVersioningCommand | GetObjectCommand | ListObjectVersionsCommand | PutObjectCommand;
type Version = { id: string; eTag: string; bytes: Buffer };

/** The fake models a general-purpose versioned bucket and enforces the current ETag, not a fabricated Put VersionId. */
function fixture() {
  const calls: Command[] = [];
  const versions: Version[] = [];
  const putConditions: unknown[] = [];
  const putOptions: unknown[] = [];
  const attestations: unknown[] = [];
  let transportAttempts = 0;
  const knobs: { versioning?: string; list?: Record<string, unknown>; get?: Record<string, unknown>; put?: Record<string, unknown>;
    latestGetError?: Error; putError?: Error; putErrorAfterCommit?: Error; mutateStoredPut?: (body: Buffer) => Buffer;
    replayAt?: 'finalizeRequest' | 'initialize';
    firstInstall?: unknown; bucketProof?: unknown; denyCreate?: boolean } = {};
  async function send(command: Command, options?: unknown) {
    calls.push(command);
    expect(command.input).toMatchObject(owner);
    if (command instanceof GetBucketVersioningCommand) return { $metadata: metadata, Status: knobs.versioning ?? 'Enabled' };
    const current = versions.at(-1);
    if (command instanceof ListObjectVersionsCommand) {
      expect(command.input).toEqual({ ...owner, Prefix: key, MaxKeys: 17 });
      return { $metadata: metadata, Name: bucket, Prefix: key, MaxKeys: 17, KeyMarker: '', VersionIdMarker: '', IsTruncated: false,
        Versions: [...versions].reverse().map((v) => ({ Key: key, VersionId: v.id, ETag: v.eTag, Size: v.bytes.length, IsLatest: current === v })), ...knobs.list };
    }
    if (command instanceof GetObjectCommand) {
      expect(command.input).toMatchObject({ ...object, ChecksumMode: 'ENABLED' });
      if (command.input.VersionId === undefined && knobs.latestGetError) throw knobs.latestGetError;
      const version = command.input.VersionId === undefined ? current : versions.find((v) => v.id === command.input.VersionId);
      if (!version) throw failure(404, 'NoSuchKey');
      if (command.input.IfMatch !== version.eTag) throw failure(412, 'PreconditionFailed');
      return { $metadata: metadata, VersionId: version.id, ETag: version.eTag, ContentType: 'application/json',
        ContentLength: version.bytes.length, ChecksumSHA256: checksum(version.bytes), Body: Readable.from([version.bytes]), ...knobs.get };
    }
    if (!(command instanceof PutObjectCommand)) throw new Error('unexpected S3 command');
    putOptions.push(options);
    if (knobs.replayAt) {
      // Use the actual command's Smithy stack. A fake retry or redirect layer re-enters it
      // after loss of the first response, without a client, credentials or real transport.
      const stack = command.middlewareStack.clone();
      const replay = <Args, Result>(next: (args: Args) => Promise<Result>) => async (args: Args) => {
        try { return await next(args); }
        catch { return next(args); }
      };
      if (knobs.replayAt === 'initialize') stack.add(replay, { step: 'initialize' });
      else stack.add(replay, { step: 'finalizeRequest' });
      await stack.resolve(async () => {
        if (++transportAttempts === 1) throw new Error('lost response');
        return { response: {}, output: { $metadata: metadata } };
      }, {})({ input: command.input });
    }
    const { Body, ChecksumSHA256, IfMatch, IfNoneMatch } = command.input;
    expect(Buffer.isBuffer(Body)).toBe(true);
    const bytes = Body as Buffer;
    expect(command.input).toEqual({ ...object, Body, ContentType: 'application/json', ContentLength: bytes.length,
      ChecksumSHA256: checksum(bytes), ...(IfMatch === undefined ? { IfNoneMatch: '*' } : { IfMatch }) });
    putConditions.push(IfMatch ?? IfNoneMatch);
    if (knobs.putError) throw knobs.putError;
    if (current ? IfMatch !== current.eTag : IfNoneMatch !== '*') throw failure(412, 'PreconditionFailed');
    const version = { id: `v/${versions.length + 1}+opaque`, eTag: `"opaque-${versions.length + 1}"`, bytes: knobs.mutateStoredPut?.(bytes) ?? bytes };
    versions.push(version);
    if (knobs.putErrorAfterCommit) throw knobs.putErrorAfterCommit;
    return { $metadata: metadata, VersionId: version.id, ETag: version.eTag, ChecksumSHA256, ...knobs.put };
  }
  const trust: PortalCheckpointTrust = {
    async verifyArtifactBucket(target) {
      expect(target).toEqual(scope);
      return knobs.bucketProof ?? target;
    },
    async verifyFirstInstall(target) {
      expect(target).toEqual(scope);
      return knobs.firstInstall ?? { ...target, kind: 'first-install', evidenceId: 'd'.repeat(64) };
    },
    async verifyCreateTransition(evidence) {
      attestations.push(evidence);
      if (knobs.denyCreate) throw new Error('private verification details');
      return 'verified';
    },
  };
  const client = { send } as Pick<S3Client, 'send'>;
  return { calls, versions, putConditions, putOptions, attestations, knobs, trust, client,
    get transportAttempts() { return transportAttempts; },
    store: () => createPortalCheckpointStore(installation, client, trust) };
}

describe('native portal checkpoint store with a fake SDK sender', () => {
  it('never returns synthetic pins from an empty bucket; first initialize is independent and conditional', async () => {
    const f = fixture();
    const store = await f.store();
    await expect(store.readCurrent()).rejects.toMatchObject({ reason: 'checkpoint-missing' });
    expect(f.putConditions).toEqual([]);
    const saved = await store.initialize();
    expect(saved.receipt).toEqual({ versionId: 'v/1+opaque', eTag: '"opaque-1"' });
    expect(saved.record.stacks).toEqual({ regional: { state: 'unrecorded' }, edge: { state: 'unrecorded' },
      zone: { state: 'unrecorded' }, certificate: { state: 'unrecorded' }, managementReaders: { state: 'unrecorded' } });
    expect(await store.readCurrent()).toEqual(saved);
    await expect(store.initialize()).rejects.toMatchObject({ reason: 'checkpoint-exists' });
    expect(f.putConditions).toEqual(['*']);
  });

  it.each([true, { mode: 'closed' }, { ...scope, bucket: 'other-bucket', kind: 'first-install', evidenceId: 'd'.repeat(64) }])(
    'rejects a flag, candidate or misbound first-install proof (%j)', async (proof) => {
      const f = fixture();
      f.knobs.firstInstall = proof;
      await expect((await f.store()).initialize()).rejects.toMatchObject({ reason: 'first-install-unverified' });
      expect(f.putConditions).toEqual([]);
    },
  );

  it.each([
    { DeleteMarkers: [{ Key: key, IsLatest: true, VersionId: 'old-delete' }] },
    { IsTruncated: true, NextKeyMarker: key },
    { IsTruncated: undefined },
    { Versions: [{}] },
    { Versions: [{ Key: `${key}.bak`, IsLatest: true, VersionId: 'another-key', ETag: '"opaque"', Size: 4 }] },
    { Versions: [{ Key: key, IsLatest: false, VersionId: 'no-current', ETag: '"opaque"', Size: 4 }] },
  ])('will not initialize on deleted or ambiguous history (%j)', async (reply) => {
    const f = fixture();
    f.knobs.list = reply;
    await expect((await f.store()).initialize()).rejects.toMatchObject({ reason: 'checkpoint-history' });
    expect(f.putConditions).toEqual([]);
  });

  it('refuses a different bucket binding before S3 and suspended versioning before object access', async () => {
    const f = fixture();
    f.knobs.bucketProof = { ...scope, orgInfraAccountId: '333333333333' };
    await expect(f.store()).rejects.toMatchObject({ reason: 'artifact-bucket-unverified' });
    expect(f.calls).toHaveLength(0);
    delete f.knobs.bucketProof;
    f.knobs.versioning = 'Suspended';
    await expect((await f.store()).initialize()).rejects.toMatchObject({ reason: 'bucket-versioning' });
    expect(f.calls.map((call) => call.constructor)).toEqual([GetBucketVersioningCommand]);
  });

  it('keeps original approved CREATE while a stack ID is pinned pending and when settled ownership is recorded', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    const pending = await store.advance(initial.receipt, begin);
    expect(pending.record.stacks.regional).toEqual({ state: 'pending', intent: initialEvidence });
    const pinned = await store.advance(pending.receipt, record);
    expect(pinned.record.stacks.regional).toEqual({ state: 'pending', intent: initialEvidence, stackId, changeSetId });
    const owned = await store.advance(pinned.receipt, promote);
    expect(owned.record.stacks.regional).toEqual({ state: 'owned', intent: initialEvidence, stackId, changeSetId });
    expect(owned.record.stacks.edge).toEqual({ state: 'unrecorded' });
    expect(await (await f.store()).readCurrent()).toEqual(owned);
    expect(f.putConditions).toEqual(['*', '"opaque-1"', '"opaque-2"', '"opaque-3"']);
    expect(f.attestations.at(-1)).toMatchObject({ target: scope, transition: promote, prior: pinned.record.stacks.regional });
    const reads = f.calls.filter((c) => c instanceof GetObjectCommand);
    expect(reads.map((g) => [g.input.VersionId, g.input.IfMatch])).toContainEqual(['v/1+opaque', '"opaque-1"']);
    expect(reads.at(-1)?.input).toEqual({ ...object, IfMatch: '"opaque-4"', ChecksumMode: 'ENABLED' });
  });

  it('denies shortcuts, rewrites and wrong-account or replacement IDs, including after reopening', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    await expect(store.advance(initial.receipt, record)).rejects.toMatchObject({ reason: 'invalid-transition' });
    const pending = await store.advance(initial.receipt, begin);
    await expect(store.advance(pending.receipt, promote)).rejects.toMatchObject({ reason: 'invalid-transition' });
    await expect(store.advance(pending.receipt, { ...record, stackId: stackId.replace('222222222222', '111111111111') }))
      .rejects.toMatchObject({ reason: 'invalid-transition' });
    await expect(store.advance(pending.receipt, { ...begin, intent: { ...initialEvidence, templateSha256: 'e'.repeat(64) } }))
      .rejects.toMatchObject({ reason: 'invalid-transition' });
    const pinned = await store.advance(pending.receipt, record);
    await expect(store.advance(pinned.receipt, { ...promote, stackId: `${stackId}-replacement` }))
      .rejects.toMatchObject({ reason: 'invalid-transition' });
    const owned = await store.advance(pinned.receipt, promote);
    await expect((await f.store()).advance(owned.receipt, begin)).rejects.toMatchObject({ reason: 'invalid-transition' });
    await expect(store.advance(owned.receipt, { kind: 'delete', slot: 'regional' })).rejects.toMatchObject({ reason: 'invalid-transition' });
    expect(f.putConditions).toHaveLength(4);
  });

  it('does not treat shaped input, a matching ARN or status as independent CREATE verification', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    f.knobs.denyCreate = true;
    await expect(store.advance(initial.receipt, begin)).rejects.toMatchObject({ reason: 'create-unverified' });
    expect(f.putConditions).toEqual(['*']);
    f.knobs.denyCreate = false;
    const pending = await store.advance(initial.receipt, begin);
    const pinned = await store.advance(pending.receipt, record);
    f.knobs.denyCreate = true;
    await expect(store.advance(pinned.receipt, promote)).rejects.toMatchObject({ reason: 'create-unverified' });
    expect((await store.readCurrent()).record.stacks.regional.state).toBe('pending');
  });

  it.each([409, 412])('reports a one-attempt %i conflict with no overwrite fallback or retry', async (status) => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    f.knobs.putError = failure(status, status === 409 ? 'ConditionalRequestConflict' : 'PreconditionFailed', { attempts: 1, totalRetryDelay: 0 });
    await expect(store.advance(initial.receipt, begin)).rejects.toMatchObject({ reason: 'checkpoint-conflict' });
    expect(f.putConditions).toEqual(['*', '"opaque-1"']);
    expect(await store.readCurrent()).toEqual(initial);
  });

  it.each([409, 412])('treats %i after an SDK replay of a committed write as uncertain', async (status) => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    f.knobs.putErrorAfterCommit = failure(status, status === 409 ? 'ConditionalRequestConflict' : 'PreconditionFailed', { attempts: 2 });
    await expect(store.advance(initial.receipt, begin)).rejects.toMatchObject({ reason: 'write-uncertain' });
    expect(f.putConditions).toEqual(['*', '"opaque-1"']);
    expect((await store.readCurrent()).record.stacks.regional).toEqual({ state: 'pending', intent: initialEvidence });
  });

  it.each([{}, { attempts: 1, totalRetryDelay: 50 }])('does not count %j as single-attempt conflict evidence', async (retryMetadata) => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    f.knobs.putError = failure(412, 'PreconditionFailed', retryMetadata);
    await expect(store.advance(initial.receipt, begin)).rejects.toMatchObject({ reason: 'write-uncertain' });
    expect(f.putConditions).toEqual(['*', '"opaque-1"']);
    expect(await store.readCurrent()).toEqual(initial);
  });

  it.each(['finalizeRequest', 'initialize'] as const)('denies a second transport dispatch from the %s step', async (step) => {
    const f = fixture();
    const store = await f.store();
    f.knobs.replayAt = step;
    await expect(store.initialize()).rejects.toMatchObject({ reason: 'write-uncertain' });
    expect(f.transportAttempts).toBe(1);
    expect(f.calls.filter((c) => c instanceof PutObjectCommand)).toHaveLength(1);
  });

  it('requests a fresh SDK handler for each guarded write (including when client middleware caching is enabled)', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    await store.advance(initial.receipt, begin);
    // Smithy send skips its middleware cache when an HTTP options object is supplied.
    expect(f.putOptions).toEqual([{}, {}]);
  });

  it('compares the whole prior receipt against current, including a mismatched version with the same ETag', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    await expect(store.advance({ ...initial.receipt, versionId: 'v-other' }, begin)).rejects.toMatchObject({ reason: 'checkpoint-conflict' });
    await expect(store.advance({ ...initial.receipt, eTag: '*' }, begin)).rejects.toMatchObject({ reason: 'invalid-receipt' });
    expect(f.putConditions).toEqual(['*']);
    expect(f.attestations).toHaveLength(0);
  });

  it.each([{ VersionId: 'null' }, { ETag: '*' }, { ChecksumSHA256: undefined }, { VersionId: undefined }])(
    'will not return an ambiguous successful write receipt (%j)', async (reply) => {
      const f = fixture();
      f.knobs.put = reply;
      await expect((await f.store()).initialize()).rejects.toMatchObject({ reason: 'write-uncertain' });
      expect(f.putConditions).toEqual(['*']);
    },
  );

  it('requires readback of the actual submitted bytes, not just the write response receipt', async () => {
    const f = fixture();
    f.knobs.mutateStoredPut = (body) => Buffer.from(body.toString().replace('d'.repeat(64), 'e'.repeat(64)));
    await expect((await f.store()).initialize()).rejects.toMatchObject({ reason: 'write-uncertain' });
    expect(f.putConditions).toEqual(['*']);
  });

  it.each([{ DeleteMarker: true }, { ContentLength: 100_000 }, { VersionId: 'null' }, { VersionId: 'v-other' },
    { ETag: '"other"' }, { ContentEncoding: 'gzip' }, { ContentRange: 'bytes 0-1/2' }, { Body: undefined }, { ChecksumSHA256: 'wrong' },
    { Body: Readable.from([Buffer.alloc(8193)]) }, { Body: Readable.from([Buffer.from('short')]) }])(
    'fails closed on unsafe current readback (%j)', async (reply) => {
      const f = fixture();
      const store = await f.store();
      await store.initialize();
      f.knobs.get = reply;
      await expect(store.readCurrent()).rejects.toMatchObject({ reason: 'checkpoint-read' });
      expect(f.putConditions).toEqual(['*']);
    },
  );

  it('never falls back to an ancestor if the latest version disappears between listing and GET', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    await store.advance(initial.receipt, begin);
    f.knobs.latestGetError = failure(404, 'NoSuchKey');
    await expect(store.readCurrent()).rejects.toMatchObject({ reason: 'checkpoint-read' });
    await expect(store.initialize()).rejects.toMatchObject({ reason: 'checkpoint-exists' });
    expect(f.putConditions).toEqual(['*', '"opaque-1"']);
  });

  it.each([
    { slot: 'edge' as const, region: 'us-east-1', account: '222222222222', name: 'OrgForgePortalEdge' },
    { slot: 'zone' as const, region: 'eu-west-1', account: '222222222222', name: 'OrgForgePortalZone' },
    { slot: 'certificate' as const, region: 'us-east-1', account: '222222222222', name: 'OrgForgePortalCertificate' },
    { slot: 'managementReaders' as const, region: 'eu-west-1', account: '111111111111', name: 'OrgForgePortalManagementRead' },
  ])('uses exact native target coordinates for $slot', async ({ slot, region, account, name }) => {
    const store = await fixture().store();
    const initial = await store.initialize();
    const pending = await store.advance(initial.receipt, { ...begin, slot });
    const prefix = `arn:aws:cloudformation:${region}:${account}`;
    const native = { ...record, slot, stackId: `${prefix}:stack/${name}/opaque-id`, changeSetId: `${prefix}:changeSet/portal-initial/change-id` };
    await expect(store.advance(pending.receipt, { ...native, changeSetId: native.changeSetId.replace('portal-initial', 'foreign-change') }))
      .rejects.toMatchObject({ reason: 'invalid-transition' });
    await expect(store.advance(pending.receipt, { ...native, stackId: native.stackId.replace(region, 'us-west-2') }))
      .rejects.toMatchObject({ reason: 'invalid-transition' });
    const pinned = await store.advance(pending.receipt, native);
    expect((await store.advance(pinned.receipt, { ...native, kind: 'promote-create' })).record.stacks[slot])
      .toMatchObject({ state: 'owned', stackId: native.stackId, changeSetId: native.changeSetId });
  });

  it('does not accept hidden predecessors or re-synthesize genesis', async () => {
    const f = fixture();
    const store = await f.store();
    const initial = await store.initialize();
    await store.advance(initial.receipt, begin);
    f.versions.shift();
    await expect(store.readCurrent()).rejects.toMatchObject({ reason: 'checkpoint-history' });
    await expect(store.initialize()).rejects.toMatchObject({ reason: 'checkpoint-exists' });
  });

  it.each([
    (text: string) => text.replace('"version":1', '"version":1,"version":1'),
    (text: string) => text.replace('"version":1', '"version":1,"durablyClosed":true'),
    (text: string) => text.replaceAll('eu-west-1', 'us-west-2'),
    (text: string) => text.replace('"first-install"', '"owned"'),
    (text: string) => `${text}garbage`,
  ])('rejects a corrupted or misbound JSON object even with matching SDK checksum', async (corrupt) => {
    const f = fixture();
    const store = await f.store();
    await store.initialize();
    const first = f.versions[0];
    first.bytes = Buffer.from(corrupt(first.bytes.toString('utf8')));
    await expect(store.readCurrent()).rejects.toMatchObject({ reason: 'checkpoint-invalid' });
  });
});
