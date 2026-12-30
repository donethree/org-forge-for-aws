import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  GetBucketVersioningCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3ServiceException,
  type S3Client, type GetObjectCommandOutput,
} from '@aws-sdk/client-s3';
import { organizationArtifactBucketName } from '../config/names.js';
import {
  checkpointEntry, checkpointInstallation, checkpointReceipt, checkpointTarget, createTransition, firstInstallProof,
  maxCheckpointVersions, nextPin, sameTarget, unrecordedPins,
  type CheckpointEntry, type PortalCheckpointPin, type PortalCheckpointPins, type PortalCheckpointReceipt, type PortalCheckpointTarget,
} from './checkpoint-record.js';

const MAX_JSON_BYTES = 8192;

type CreateTransition = Exclude<CheckpointEntry['event'], { kind: 'first-install' }>;
export type PortalCheckpointTrust = Readonly<{
  /** Independently establish installation and native pipeline ownership of this exact bucket in the org-infra home Region.
   * Return the verified target, not input config or a release candidate. Pin the sender's effective endpoint/principal independently.
   * A deployment also needs independently enforced checkpoint-key writer isolation and retention of every version (see report). */
  verifyArtifactBucket(target: PortalCheckpointTarget): Promise<unknown>;
  /** Return the exact target with kind 'first-install' and an evidenceId (lowercase SHA-256 reference).
   * Privileged independent evidence must exclude any previous portal installation or checkpoint (including erased history)
   * and authorize this genesis now. Missing S3 data, absent stack names, closed source and operator flags are not that proof. */
  verifyFirstInstall(target: PortalCheckpointTarget): Promise<unknown>;
  /** Verify original approved CREATE request, native create response, or independently settled original CREATE outcome,
   * respectively. A matching name, tag, status, candidate or shaped caller receipt alone never suffices. */
  verifyCreateTransition(evidence: Readonly<{
    target: PortalCheckpointTarget; transition: Readonly<CreateTransition>; prior: PortalCheckpointPin;
  }>): Promise<'verified'>;
}>;

export type PortalCheckpoint = Readonly<{
  receipt: PortalCheckpointReceipt;
  record: Readonly<{ version: 1; target: PortalCheckpointTarget; firstInstallEvidenceId: string; stacks: PortalCheckpointPins }>;
}>;

type Denial = 'invalid-installation' | 'artifact-bucket-unverified' | 'bucket-versioning' | 'checkpoint-history' |
  'checkpoint-missing' | 'checkpoint-exists' | 'first-install-unverified' | 'checkpoint-read' | 'checkpoint-invalid' |
  'invalid-transition' | 'create-unverified' | 'invalid-receipt' | 'checkpoint-conflict' | 'write-uncertain';

export class PortalCheckpointError extends Error {
  constructor(readonly reason: Denial) {
    super(`portal checkpoint: ${reason}`);
    this.name = 'PortalCheckpointError';
  }
}

type ListedVersion = Readonly<{ receipt: PortalCheckpointReceipt; size: number; latest: boolean }>;
const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('base64');
const encode = (entry: CheckpointEntry) => Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
const sameReceipt = (a: PortalCheckpointReceipt, b: PortalCheckpointReceipt) => a.versionId === b.versionId && a.eTag === b.eTag;

async function readBody(reply: GetObjectCommandOutput, size: number): Promise<Buffer> {
  // The injected Node SDK sender uses the native Readable response, not transformToString (which buffers without a bound).
  const body = reply?.Body;
  if (!(body instanceof Readable)) throw new PortalCheckpointError('checkpoint-read');
  try {
    const bytes = Buffer.alloc(size);
    let length = 0;
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array) || chunk.byteLength > size - length) throw new PortalCheckpointError('checkpoint-read');
      bytes.set(chunk, length);
      length += chunk.byteLength;
    }
    if (length !== size || reply.ChecksumSHA256 !== sha256(bytes)) throw new PortalCheckpointError('checkpoint-read');
    return bytes;
  } catch {
    body.destroy();
    throw new PortalCheckpointError('checkpoint-read');
  }
}

/** Pin storage only. Does not establish deploy permission, independent live stack evidence, closure or canonical history. */
export async function createPortalCheckpointStore(
  installation: unknown,
  client: Pick<S3Client, 'send'>,
  trust: PortalCheckpointTrust,
) {
  const checked = checkpointInstallation.safeParse(installation);
  if (!checked.success) throw new PortalCheckpointError('invalid-installation');
  const { verifyArtifactBucket, verifyFirstInstall, verifyCreateTransition } = trust;
  const target = Object.freeze({ ...checked.data, bucket: organizationArtifactBucketName(checked.data.organizationName),
    key: `org-forge/portal/ownership/v1/${checked.data.installationId}.json` });
  try {
    const verified = checkpointTarget.parse(await verifyArtifactBucket(target));
    if (!sameTarget(verified, target)) throw new Error();
  } catch {
    throw new PortalCheckpointError('artifact-bucket-unverified');
  }

  const bucket = { Bucket: target.bucket, ExpectedBucketOwner: target.orgInfraAccountId };
  const entryKey = { ...bucket, Key: target.key };

  async function requireVersioning() {
    let status;
    try { status = await client.send(new GetBucketVersioningCommand(bucket)); }
    catch { throw new PortalCheckpointError('bucket-versioning'); }
    if (status?.$metadata?.httpStatusCode !== 200 || status.Status !== 'Enabled') throw new PortalCheckpointError('bucket-versioning');
  }

  async function listHistory(): Promise<Map<string, ListedVersion>> {
    const limit = maxCheckpointVersions + 1;
    let page;
    try { page = await client.send(new ListObjectVersionsCommand({ ...bucket, Prefix: target.key, MaxKeys: limit })); }
    catch { throw new PortalCheckpointError('checkpoint-history'); }
    const emptyList = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
    const emptyMarker = (value: unknown) => value === undefined || value === '';
    if (page?.$metadata?.httpStatusCode !== 200 || page.Name !== target.bucket || page.Prefix !== target.key || page.MaxKeys !== limit ||
        page.IsTruncated !== false || !emptyMarker(page.KeyMarker) || !emptyMarker(page.VersionIdMarker) ||
        page.NextKeyMarker !== undefined || page.NextVersionIdMarker !== undefined || page.Delimiter !== undefined ||
        !emptyList(page.CommonPrefixes) || !emptyList(page.DeleteMarkers)) throw new PortalCheckpointError('checkpoint-history');

    const versions = page.Versions === undefined ? [] : page.Versions;
    if (!Array.isArray(versions) || versions.length > maxCheckpointVersions) throw new PortalCheckpointError('checkpoint-history');
    const listed = new Map<string, ListedVersion>();
    const eTags = new Set<string>();
    let current = 0;
    for (const row of versions) {
      const receipt = checkpointReceipt.safeParse({ versionId: row?.VersionId, eTag: row?.ETag });
      const size = row?.Size;
      if (!receipt.success || row.Key !== target.key || typeof row.IsLatest !== 'boolean' || typeof size !== 'number' ||
          !Number.isInteger(size) || size <= 0 || size > MAX_JSON_BYTES || listed.has(receipt.data.versionId) || eTags.has(receipt.data.eTag)) {
        throw new PortalCheckpointError('checkpoint-history');
      }
      if (row.IsLatest) current++;
      eTags.add(receipt.data.eTag);
      listed.set(receipt.data.versionId, { receipt: Object.freeze(receipt.data), size, latest: row.IsLatest });
    }
    if (current !== (listed.size > 0 ? 1 : 0)) throw new PortalCheckpointError('checkpoint-history');
    return listed;
  }

  async function getEntry(listed: ListedVersion): Promise<CheckpointEntry> {
    const { receipt, size, latest } = listed;
    let reply;
    try {
      // Explicit version on ancestors; omit only for the latest check, where we require both the expected ETag and returned VersionId.
      reply = await client.send(new GetObjectCommand({ ...entryKey, IfMatch: receipt.eTag, ChecksumMode: 'ENABLED',
        ...(latest ? {} : { VersionId: receipt.versionId }) }));
    } catch {
      throw new PortalCheckpointError('checkpoint-read');
    }
    if (reply?.$metadata?.httpStatusCode !== 200 || (reply.DeleteMarker !== undefined && reply.DeleteMarker !== false) ||
        reply.VersionId !== receipt.versionId || reply.ETag !== receipt.eTag || reply.ContentLength !== size ||
        reply.ContentType !== 'application/json' || reply.ContentEncoding !== undefined || reply.ContentRange !== undefined) {
      if (reply?.Body instanceof Readable) reply.Body.destroy();
      throw new PortalCheckpointError('checkpoint-read');
    }

    const bytes = await readBody(reply, size);
    try {
      const entry = checkpointEntry.parse(JSON.parse(bytes.toString('utf8')));
      // Check the exact internal wire format. In particular JSON.parse silently accepts duplicate keys.
      if (!sameTarget(entry.target, target) || !bytes.equals(encode(entry))) throw new Error();
      return entry;
    } catch {
      throw new PortalCheckpointError('checkpoint-invalid');
    }
  }

  async function readJournal(written?: { receipt: PortalCheckpointReceipt; body: Buffer }): Promise<PortalCheckpoint> {
    await requireVersioning();
    const listed = await listHistory();
    if (!listed.size) throw new PortalCheckpointError('checkpoint-missing');
    const entries = new Map<string, CheckpointEntry>();
    let latest: ListedVersion | undefined;
    for (const version of listed.values()) {
      if (version.latest) latest = version;
      else entries.set(version.receipt.versionId, await getEntry(version));
    }
    if (!latest) throw new PortalCheckpointError('checkpoint-history');
    const events = [];
    let entry = await getEntry(latest);
    if (written && (!sameReceipt(latest.receipt, written.receipt) || !written.body.equals(encode(entry)))) {
      throw new PortalCheckpointError('write-uncertain');
    }
    while (entry.previous !== null) {
      const parent = entry.previous;
      events.push(entry.event);
      const found = entries.get(parent.versionId);
      const receipt = listed.get(parent.versionId)?.receipt;
      if (!found || !receipt || !sameReceipt(parent, receipt)) throw new PortalCheckpointError('checkpoint-history');
      entries.delete(parent.versionId); // Never revisit a version or accept a fork, cycle or orphan.
      entry = found;
    }
    if (entries.size || entry.event.kind !== 'first-install') throw new PortalCheckpointError('checkpoint-history');
    let stacks = unrecordedPins();
    for (const event of events.reverse()) {
      if (event.kind === 'first-install') throw new PortalCheckpointError('checkpoint-history');
      const pin = nextPin(target, stacks[event.slot], event);
      if (!pin) throw new PortalCheckpointError('checkpoint-history');
      stacks = Object.freeze({ ...stacks, [event.slot]: pin });
    }
    return Object.freeze({ receipt: latest.receipt, record: Object.freeze({ version: 1, target, firstInstallEvidenceId: entry.event.evidenceId, stacks }) });
  }

  const readCurrent = () => readJournal();

  async function append(event: CheckpointEntry['event'], previous: PortalCheckpointReceipt | null): Promise<PortalCheckpoint> {
    // Parsing before encoding establishes the one permitted field ordering, shared with the reader.
    const body = encode(checkpointEntry.parse({ version: 1, target, previous, event }));
    if (body.length > MAX_JSON_BYTES) throw new PortalCheckpointError('checkpoint-invalid');
    const checksum = sha256(body);
    const command = new PutObjectCommand({ ...entryKey, Body: body, ContentType: 'application/json',
      ContentLength: body.length, ChecksumSHA256: checksum, ...(previous ? { IfMatch: previous.eTag } : { IfNoneMatch: '*' }) });
    // This step is downstream of the pinned SDK's retry and S3 Region redirect middleware.
    // Those can re-enter the stack, but only one call can reach the transport for this command.
    let dispatched = false;
    command.middlewareStack.add((next) => async (args) => {
      if (dispatched) throw new PortalCheckpointError('write-uncertain');
      dispatched = true;
      return next(args);
    }, { step: 'deserialize', priority: 'low', name: 'portalCheckpointSingleDispatch' });
    let response;
    try {
      // A supplied HTTP options object disables Smithy's per-constructor middleware cache.
      response = await client.send(command, {});
    } catch (error) {
      const metadata = error instanceof S3ServiceException ? error.$metadata : undefined;
      const conflict = (metadata?.httpStatusCode === 409 || metadata?.httpStatusCode === 412) &&
        metadata.attempts === 1 && (metadata.totalRetryDelay === undefined || metadata.totalRetryDelay === 0);
      throw new PortalCheckpointError(conflict ? 'checkpoint-conflict' : 'write-uncertain');
    }

    const receipt = checkpointReceipt.safeParse({ versionId: response?.VersionId, eTag: response?.ETag });
    if (!receipt.success || response?.$metadata?.httpStatusCode !== 200 || response.ChecksumSHA256 !== checksum ||
        receipt.data.versionId === previous?.versionId || receipt.data.eTag === previous?.eTag) throw new PortalCheckpointError('write-uncertain');
    try {
      return await readJournal({ receipt: receipt.data, body });
    } catch {
      // The write may have landed. Never retry, initialize afresh, or return a success receipt on this path.
      throw new PortalCheckpointError('write-uncertain');
    }
  }

  async function initialize(): Promise<PortalCheckpoint> {
    await requireVersioning();
    if ((await listHistory()).size) throw new PortalCheckpointError('checkpoint-exists');
    let proof;
    try { proof = firstInstallProof.parse(await verifyFirstInstall(target)); }
    catch { throw new PortalCheckpointError('first-install-unverified'); }
    if (!sameTarget(proof, target)) throw new PortalCheckpointError('first-install-unverified');
    // Recheck after potentially slow independent attestation. A delete marker is not a genesis condition,
    // even though S3 If-None-Match can succeed over a current delete marker.
    await requireVersioning();
    if ((await listHistory()).size) throw new PortalCheckpointError('checkpoint-exists');
    return append({ kind: 'first-install', evidenceId: proof.evidenceId }, null);
  }

  async function advance(expectedReceipt: unknown, proposed: unknown): Promise<PortalCheckpoint> {
    const expected = checkpointReceipt.safeParse(expectedReceipt);
    if (!expected.success) throw new PortalCheckpointError('invalid-receipt');
    const parsed = createTransition.safeParse(proposed);
    if (!parsed.success) throw new PortalCheckpointError('invalid-transition');
    const transition = Object.freeze(parsed.data);
    const current = await readCurrent();
    if (!sameReceipt(current.receipt, expected.data)) throw new PortalCheckpointError('checkpoint-conflict');
    const prior = current.record.stacks[transition.slot];
    if (!nextPin(target, prior, transition)) throw new PortalCheckpointError('invalid-transition');

    try {
      if (await verifyCreateTransition(Object.freeze({ target, transition, prior })) !== 'verified') throw new Error();
    } catch {
      throw new PortalCheckpointError('create-unverified');
    }
    return append(transition, current.receipt);
  }

  return Object.freeze({ readCurrent, initialize, advance });
}
