import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import type { VerifiedPortalDeployInput } from '../lib/portal/deploy-input.js';
import { publishPortalObject } from '../lib/portal/published-objects.js';

const installationId = 'org-forge:111111111111:o-example123';
const orgInfraAccountId = '222222222222';
const homeRegion = 'eu-west-1';
const approvedRevision = 'a'.repeat(40);
const pipelineExecutionId = '12345678-1234-1234-1234-123456789012';
const bucket = 'org-forge-artifacts-example-367cf13ced14';
const prefix = `org-forge/portal/published/v1/${installationId}/${pipelineExecutionId}/${approvedRevision}`;
const owner = { Bucket: bucket, ExpectedBucketOwner: orgInfraAccountId };
const template = 'templates/regional-closed.json';
const metadata = { httpStatusCode: 200 };
const versionId = 'v/1+opaque=';
const bytes = Buffer.from(' { "not": "recomposed" }\n');
const checksum = (body: Buffer) => createHash('sha256').update(body).digest('base64');
type Command = GetBucketVersioningCommand | GetObjectCommand | PutObjectCommand;

function fixture(path = template, clientOverride?: Pick<S3Client, 'send'>) {
  const key = `${prefix}/${path === 'bindings.json' ? 'private/bindings.json' : path}`;
  const calls: Command[] = [];
  const objects = new Map<string, Map<string, Buffer>>();
  const knobs: { versioning?: object; put?: object; get?: object; afterPut?: () => void; failure?: Error } = {};
  const copyBuildFile = vi.fn(() => new Uint8Array(bytes));
  const copyBindingsFile = vi.fn(() => new Uint8Array(bytes));
  const copyBindings = vi.fn(() => ({ installationId, orgInfraAccountId, homeRegion, revision: approvedRevision }));
  const input = { copyBuildFile, copyBindingsFile, copyBindings } as unknown as VerifiedPortalDeployInput;
  const client = clientOverride ?? ({ send: async (command: Command) => {
    calls.push(command);
    if (command instanceof GetBucketVersioningCommand) return { $metadata: metadata, Status: 'Enabled', ...knobs.versioning };
    if (command instanceof PutObjectCommand) {
      const { Key, Body, IfNoneMatch } = command.input;
      if (objects.has(Key!) && IfNoneMatch === '*') {
        throw new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: { httpStatusCode: 412 } });
      }
      const body = Buffer.from(Body as Uint8Array);
      objects.set(Key!, new Map([[versionId, body]]));
      knobs.afterPut?.();
      if (knobs.failure) throw knobs.failure;
      return { $metadata: metadata, VersionId: versionId, ChecksumSHA256: checksum(body), ...knobs.put };
    }
    if (!(command instanceof GetObjectCommand)) throw new Error('unexpected command');
    const { Key, VersionId } = command.input;
    const versions = objects.get(Key!);
    const id = VersionId ?? Array.from(versions?.keys() ?? []).at(-1);
    const body = versions?.get(id!);
    if (!body) throw new Error('missing object');
    return { $metadata: metadata, VersionId: id, ChecksumSHA256: checksum(body), ContentLength: body.length,
      Body: Readable.from([body.subarray(0, 2), body.subarray(2)]), ...knobs.get };
  } } as Pick<S3Client, 'send'>);
  const authorization = { organizationName: 'example', installationId, orgInfraAccountId, homeRegion, approvedRevision,
    pipelineExecutionId, customTemplates: false, bucket, key, input, sender: client };
  return { calls, objects, knobs, client, authorization, input, copyBuildFile, copyBindingsFile, copyBindings, key,
    publish: (selection: unknown = path, approved: unknown = authorization) => publishPortalObject(input, selection, client, approved) };
}

describe('portal published objects (native SDK commands, in-memory versioned sender)', () => {
  it.each([template, 'assets/python.zip', 'bindings.json'])('publishes only the exact selected bytes (%s)', async (path) => {
    const f = fixture(path);
    const published = await f.publish();
    expect(Object.isFrozen(published)).toBe(true);
    expect(published).toEqual({ bucket, key: f.key, versionId, checksumSHA256: checksum(bytes), contentLength: bytes.length });
    expect(f.calls.map((command) => command.constructor)).toEqual([GetBucketVersioningCommand, PutObjectCommand, GetObjectCommand]);
    expect(f.calls.map((command) => command.input)).toEqual([
      owner,
      { ...owner, Key: f.key, Body: bytes, IfNoneMatch: '*', ContentLength: bytes.length, ChecksumSHA256: checksum(bytes),
        ContentType: path.endsWith('.zip') ? 'application/zip' : 'application/json' },
      { ...owner, Key: f.key, VersionId: versionId, ChecksumMode: 'ENABLED' },
    ]);
    expect(f.copyBuildFile.mock.calls).toEqual(path === 'bindings.json' ? [] : [[path]]);
    expect(f.copyBindingsFile).toHaveBeenCalledTimes(path === 'bindings.json' ? 1 : 0);
  });

  it('requires independent custom registry approval even if the supplied snapshot can return custom bytes', async () => {
    const f = fixture('templates/edge-active.json');
    await expect(f.publish()).rejects.toThrow(/^portal published object: invalid-request$/);
    expect(f.calls).toEqual([]);
    await expect(f.publish(undefined, { ...f.authorization, customTemplates: true })).resolves.toMatchObject({ key: f.key });
  });

  it.each(['release.json', 'bindings/../bindings.json', '../assets/python.zip', 'assets/%61uth.zip', 'assets/auth.zip\n',
    'assets/other.zip', '/templates/regional-closed.json', 'toString', 1, {}])('does not accept an unregistered selection %j', async (selection) => {
    const f = fixture(String(selection));
    await expect(f.publish(selection)).rejects.toThrow(/^portal published object: invalid-request$/);
    expect(f.copyBuildFile).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it.each([
    { bucket: 'foreign-bucket' }, { key: 'execution/PortalRelease' }, { key: 'org-forge/portal/ownership/v1/entry.json' },
    { installationId: 'org-forge:111111111111:o-other' }, { orgInfraAccountId: '333333333333' }, { homeRegion: 'us-east-1' },
    { approvedRevision: 'b'.repeat(40) }, { pipelineExecutionId: '12345678-1234-1234-1234-123456789013' },
    { pipelineExecutionId: '../foreign' }, { organizationName: 'other' }, { customTemplates: 'true' }, { endpoint: 'custom' },
  ])('rejects unbound or invalid authorization %j before touching S3', async (changes) => {
    const f = fixture();
    await expect(f.publish(undefined, { ...f.authorization, ...changes })).rejects.toThrow(/^portal published object: invalid-request$/);
    expect(f.calls).toEqual([]);
  });

  it('rejects an alternate sender and an alternate snapshot even when their data match', async () => {
    const f = fixture();
    const other = fixture();
    await expect(f.publish(undefined, { ...f.authorization, input: other.input })).rejects.toThrow(/^portal published object: invalid-request$/);
    await expect(f.publish(undefined, { ...f.authorization, sender: other.client })).rejects.toThrow(/^portal published object: invalid-request$/);
    expect(f.calls).toEqual([]);
    expect(other.calls).toEqual([]);
  });

  it.each([{ installationId: 'org-forge:111111111111:o-other' }, { approvedRevision: 'b'.repeat(40) }])(
    'does not relabel retained bytes with a different installation or revision (%j)', async (change) => {
      const f = fixture();
      const a = { ...f.authorization, ...change };
      a.key = `org-forge/portal/published/v1/${a.installationId}/${a.pipelineExecutionId}/${a.approvedRevision}/${template}`;
      await expect(f.publish(undefined, a)).rejects.toThrow(/^portal published object: invalid-request$/);
      expect(f.calls).toEqual([]);
    },
  );

  it.each(['missing', 'empty', 'oversized'] as const)('redacts and rejects %s retained bytes before I/O', async (malformed) => {
    const f = fixture();
    if (malformed === 'missing') f.copyBuildFile.mockImplementation(() => { throw new Error('private payload'); });
    else f.copyBuildFile.mockReturnValue(new Uint8Array(malformed === 'empty' ? 0 : 1024 * 1024 + 1));
    await expect(f.publish()).rejects.toThrow(/^portal published object: invalid-request$/);
    expect(f.calls).toEqual([]);
  });

  it.each([{ Status: undefined }, { Status: 'Suspended' }, { $metadata: { httpStatusCode: 403 } }])(
    'never writes without native Enabled versioning (%j)', async (reply) => {
      const f = fixture();
      f.knobs.versioning = reply;
      await expect(f.publish()).rejects.toThrow(/^portal published object: bucket-versioning$/);
      expect(f.calls).toHaveLength(1);
    },
  );

  it('reads its version even if latest has advanced and refuses to adopt a replay', async () => {
    const f = fixture();
    f.knobs.afterPut = () => { f.objects.get(f.key)!.set('new-current', bytes); };
    await expect(f.publish()).resolves.toMatchObject({ versionId });
    await expect(f.publish()).rejects.toThrow(/^portal published object: write-uncertain$/);
    expect(f.calls.map((command) => command.constructor)).toEqual([
      GetBucketVersioningCommand, PutObjectCommand, GetObjectCommand, GetBucketVersioningCommand, PutObjectCommand,
    ]);
    expect([...f.objects.get(f.key)!.keys()]).toEqual([versionId, 'new-current']);
  });

  it.each([{}, { httpStatusCode: 409 }, { httpStatusCode: 412 }, { httpStatusCode: 500 }])(
    'does not adopt, read, or retry after a lost or conflicting write response (%j)', async (details) => {
      const f = fixture();
      f.knobs.failure = new S3ServiceException({ name: 'native error', $fault: 'server', $metadata: details, message: 'private payload' });
      await expect(f.publish()).rejects.toThrow(/^portal published object: write-uncertain$/);
      expect(f.calls.map((command) => command.constructor)).toEqual([GetBucketVersioningCommand, PutObjectCommand]);
    },
  );

  it.each([{ VersionId: undefined }, { VersionId: 'null' }, { VersionId: 'v1\n' }, { ChecksumSHA256: undefined },
    { ChecksumSHA256: 'other' }, { ChecksumType: 'COMPOSITE' }, { $metadata: { httpStatusCode: 201 } }, { $metadata: { httpStatusCode: 200, attempts: 2 } }])(
    'does not read after ambiguous write success (%j)', async (reply) => {
      const f = fixture();
      f.knobs.put = reply;
      await expect(f.publish()).rejects.toThrow(/^portal published object: write-uncertain$/);
      expect(f.calls).toHaveLength(2);
    },
  );

  it.each([{ VersionId: 'different' }, { VersionId: undefined }, { ContentLength: bytes.length + 1 }, { DeleteMarker: true },
    { ContentRange: 'bytes 0-1/10' }, { ContentEncoding: 'gzip' }, { ChecksumSHA256: undefined }, { ChecksumSHA256: 'other' },
    { ChecksumType: 'COMPOSITE' }, { $metadata: { httpStatusCode: 404 } }])('closes unread streams on mismatched GET headers (%j)', async (reply) => {
    const f = fixture();
    const stream = Readable.from([bytes]);
    f.knobs.get = { Body: stream, ...reply };
    await expect(f.publish()).rejects.toThrow(/^portal published object: readback-failed$/);
    expect(stream.destroyed).toBe(true);
    expect(f.calls).toHaveLength(3);
  });

  it.each([
    ['short', () => Readable.from([bytes.subarray(0, -1)])],
    ['long', () => Readable.from([bytes, Buffer.from('more')])],
    ['non-progressing', () => Readable.from([Buffer.alloc(0), bytes])],
    ['malformed', () => Readable.from([bytes.toString()])],
    ['same length but incorrect', () => Readable.from([Buffer.alloc(bytes.length, 1)])],
    ['errored at EOF', () => Readable.from((async function* () { yield bytes; throw new Error('private payload'); })())],
  ] as const)('rejects a %s stream despite exact headers', async (_label, body) => {
    const f = fixture();
    const stream = body();
    f.knobs.get = { Body: stream };
    await expect(f.publish()).rejects.toThrow(/^portal published object: readback-failed$/);
    expect(stream.destroyed).toBe(true);
    expect(f.calls).toHaveLength(3);
  });

  it('rejects and cancels a non-Node response stream', async () => {
    const f = fixture();
    const cancel = vi.fn();
    f.knobs.get = { Body: new ReadableStream({ cancel }) };
    await expect(f.publish()).rejects.toThrow(/^portal published object: readback-failed$/);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe('portal published objects on the pinned SDK middleware stack', () => {
  function transport(status?: 500 | 301 | 403, getBody?: Readable) {
    const puts: { headers: Record<string, string>; body: Buffer }[] = [];
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    type Request = { method: string; query?: Record<string, string | string[] | null>; headers: Record<string, string>; body?: unknown };
    const client = new S3Client({
      region: homeRegion, credentials: { accessKeyId: 'local-fixture', secretAccessKey: 'local-fixture' },
      cacheMiddleware: true, maxAttempts: 3, followRegionRedirects: true, logger,
      requestHandler: { handle: async ({ method, query, headers, body }: Request) => {
        if (method === 'PUT') {
          if (!Buffer.isBuffer(body)) throw new Error('unexpected native PUT body');
          puts.push({ headers, body });
          if (status === 403) return { response: { statusCode: status, headers: {},
            body: Readable.from(['<Error><Code>AccessDenied</Code><Message>private native diagnostics</Message></Error>']) } };
          if (status) return { response: { statusCode: status, headers: { 'x-amz-bucket-region': 'us-east-1' },
            body: Readable.from([status === 500 ? '<Error><Code>InternalError</Code></Error>' : '<Error><Code>PermanentRedirect</Code></Error>']) } };
          return { response: { statusCode: 200, headers: { 'x-amz-version-id': versionId, 'x-amz-checksum-sha256': checksum(body) } } };
        }
        if (query?.versioning === '') return { response: { statusCode: 200, headers: {},
          body: Readable.from(['<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>']) } };
        if (query?.versionId !== versionId) throw new Error('unexpected HTTP request');
        return { response: { statusCode: 200, headers: { 'content-length': String(bytes.length),
          'x-amz-version-id': versionId, 'x-amz-checksum-sha256': checksum(bytes) }, body: getBody ?? Readable.from([bytes]) } };
      } },
    });
    return { client, puts, logger };
  }

  it.each([undefined, 403] as const)('silences SDK diagnostics for private publication (PUT error %s) without affecting other commands', async (status) => {
    const { client, puts, logger } = transport(status);
    const result = fixture('bindings.json', client).publish();
    if (status) await expect(result).rejects.toThrow(/^portal published object: write-uncertain$/);
    else await expect(result).resolves.toMatchObject({ versionId });
    expect(puts.map((put) => put.body)).toEqual([bytes]);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    // Configuration providers can log their own benign lookup diagnostics outside the command stack.
    for (const entry of logger.debug.mock.calls) {
      expect(entry).toEqual([expect.stringMatching(/^@smithy\/property-provider -> Not found in /)]);
    }
    expect(logger.trace).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();

    await client.send(new GetBucketVersioningCommand(owner));
    expect(logger.info).toHaveBeenCalledOnce();
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ commandName: 'GetBucketVersioningCommand' }));
  });

  it.each([false, true])('destroys a stalled native body by the EOF deadline (all bytes already sent: %s)', async (sendBytes) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let markReading!: () => void;
    const reading = new Promise<void>((resolve) => { markReading = resolve; });
    let pushed = false;
    const source = new Readable({ read() {
      markReading();
      if (sendBytes && !pushed) {
        pushed = true;
        this.push(bytes);
      }
      // No EOF, even when every expected byte has reached the reader.
    } });
    const { client, puts } = transport(undefined, source);
    const result = vi.fn();
    const publication = fixture('bindings.json', client).publish().then(
      (receipt) => result(receipt), (error: unknown) => result(error),
    );
    try {
      await reading;
      await vi.advanceTimersByTimeAsync(59_999);
      expect(result).not.toHaveBeenCalled();
      expect(source.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toHaveBeenCalledExactlyOnceWith(new Error('portal published object: readback-failed'));
      expect(source.destroyed).toBe(true);
      expect(puts).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      source.destroy();
      vi.useRealTimers();
      await publication;
    }
  });

  it.each([false, true])('clears the body deadline after prompt readback (wrong bytes: %s)', async (wrongBytes) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const f = fixture('bindings.json');
      if (wrongBytes) f.knobs.get = { Body: Readable.from([Buffer.alloc(bytes.length)]) };
      const result = f.publish();
      if (wrongBytes) await expect(result).rejects.toThrow(/^portal published object: readback-failed$/);
      else await expect(result).resolves.toMatchObject({ versionId });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([500, 301] as const)('never dispatches a second PUT for a native %i', async (status) => {
    const { client, puts } = transport(status);
    await expect(fixture(template, client).publish()).rejects.toThrow(/^portal published object: write-uncertain$/);
    expect(puts).toHaveLength(1);
  });

  it('uses a fresh single-dispatch guard for different native writes through a cached client', async () => {
    const { client, puts } = transport();
    await expect(fixture(template, client).publish()).resolves.toMatchObject({ versionId });
    await expect(fixture('assets/auth.zip', client).publish()).resolves.toMatchObject({ versionId });
    expect(puts).toHaveLength(2);
    for (const put of puts) {
      expect(put.headers).toMatchObject({ 'if-none-match': '*', 'x-amz-expected-bucket-owner': orgInfraAccountId,
        'content-length': String(bytes.length), 'x-amz-checksum-sha256': checksum(bytes) });
      expect(put.body).toEqual(bytes);
    }
  });
});
