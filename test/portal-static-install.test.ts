import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import {
  GetBucketAclCommand, GetBucketOwnershipControlsCommand, GetBucketPolicyStatusCommand, GetBucketVersioningCommand,
  GetObjectCommand, GetPublicAccessBlockCommand, PutObjectCommand, S3Client, S3ServiceException,
} from '@aws-sdk/client-s3';
import { describe, expect, it, vi } from 'vitest';
import { verifyPortalDeployInput, type VerifiedPortalDeployInput } from '../lib/portal/deploy-input.js';
import { installInitialPortalStatic } from '../lib/portal/static-install.js';

const installationId = 'org-forge:111111111111:o-fixture';
const orgInfraAccountId = '222222222222';
const homeRegion = 'us-west-2';
const approvedRevision = 'a'.repeat(40);
const coordinates = { installationId, orgInfraAccountId, homeRegion };
const stackId = 'arn:aws:cloudformation:us-west-2:222222222222:stack/OrgForgePortal/ae53b48b-1111-2222-3333-9fa5dc3ca678';
const bucket = 'orgforgeportal-portalwebwebsitebucket-ab12cd34-0123456789ab';
const owner = { Bucket: bucket, ExpectedBucketOwner: orgInfraAccountId };
const js = 'assets/index-C4_abc-9.js';
const css = 'assets/index-A4_bcd-8.css';
const index = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Org Forge Portal</title>
    <base href="/" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <link rel="icon" type="image/x-icon" href="/favicon.ico" />
    <script type="module" crossorigin src="/${js}"></script>
    <link rel="stylesheet" crossorigin href="/${css}">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>\n`;
const files = new Map([
  ['index.html', Buffer.from(index)], ['favicon.ico', Buffer.from([0, 0, 1, 0, 0xff])],
  [js, Buffer.from('const title = "Portal";\n')], [css, Buffer.from('#root{color:#123}\n')],
]);
const keys = [js, css, 'favicon.ico', 'index.html'];
const immutable = 'private, max-age=31536000, immutable';
const meta = { $metadata: { httpStatusCode: 200, attempts: 1 } };
const checksum = (body: Buffer) => createHash('sha256').update(body).digest('base64');
const objectVersions = (key: string) => `v/${keys.indexOf(key)}+opaque=`;

// Independent ZIP32 STORE fixture (including malformed/unregistered-member cases).
function zip(entries: Iterable<readonly [string, Buffer]> = files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const filename = Buffer.from(name, 'ascii');
    const file = Buffer.alloc(30);
    file.writeUInt32LE(0x04034b50);
    file.writeUInt16LE(20, 4);
    file.writeUInt16LE(33, 12);
    file.writeUInt32LE(crc32(content), 14);
    file.writeUInt32LE(content.length, 18);
    file.writeUInt32LE(content.length, 22);
    file.writeUInt16LE(filename.length, 26);
    const member = Buffer.alloc(46);
    member.writeUInt32LE(0x02014b50);
    member.writeUInt16LE(0x0314, 4);
    file.copy(member, 6, 4, 30);
    member.writeUInt32LE((name === 'run.sh' ? 0o100755 : 0o100644) * 0x10000, 38);
    member.writeUInt32LE(offset, 42);
    local.push(file, filename, content);
    central.push(member, filename);
    offset += file.length + filename.length + content.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

async function retainedBuild() {
  const templates = {
    regionalClosed: 'templates/regional-closed.json', regionalBoundClosed: 'templates/regional-bound-closed.json',
    regionalPayerClosed: 'templates/regional-payer-closed.json',
    regionalDefault: 'templates/regional-default.json', edgeDefault: 'templates/edge-default.json',
    managementReaders: 'templates/management-readers.json',
  };
  const build = new Map(Object.values(templates).map(path => [path, Buffer.from('{"Resources":{"Fixture":{}}}')]));
  build.set('assets/auth.zip', zip([['index.cjs', Buffer.from('auth, not public')]]));
  build.set('assets/python.zip', zip([
    'portal_api/__init__.py', 'portal_api/cost_reader.py', 'portal_api/init.py', 'portal_api/main.py',
    'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so', 'run.sh',
  ].map(name => [name, Buffer.from('python, not public')])));
  build.set('assets/static.zip', zip());
  build.set('release.json', Buffer.from(JSON.stringify({ ...coordinates, version: 1, revision: approvedRevision, templates,
    artifacts: [...build].map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })),
  })));
  const bindings = Buffer.from(JSON.stringify({ ...coordinates, version: 1, revision: approvedRevision, mode: 'closed', ownedStacks: {}, data: {
    version: 1, managementAccountId: '111111111111', orgInfraAccountId, homeRegion,
    organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
    projects: [{ key: 'sample', name: 'sample', environments: [] }], projectPipelines: [],
  } }));
  return verifyPortalDeployInput({ ...coordinates, approvedRevision, actualInputRevision: approvedRevision, customTemplates: false,
    buildArtifactId: 'build-v1', bindingsArtifactId: 'bindings-v1',
  }, {
    metadata: { kind: 'build', immutableId: 'build-v1' }, readFile: async path => build.get(path),
  }, {
    metadata: { kind: 'bindings', immutableId: 'bindings-v1' }, readFile: async path => path === 'bindings.json' ? bindings : undefined,
  });
}

const preflight = [GetBucketVersioningCommand, GetPublicAccessBlockCommand, GetBucketOwnershipControlsCommand,
  GetBucketAclCommand, GetBucketPolicyStatusCommand];
type Command = InstanceType<typeof preflight[number]> | PutObjectCommand | GetObjectCommand;
type Sender = Pick<S3Client, 'send'>;
const aclId = '1'.repeat(64);
function fixture(inputOverride?: VerifiedPortalDeployInput, clientOverride?: Sender) {
  const calls: Command[] = [];
  const objects = new Map<string, { body: Buffer; contentType: string; cacheControl?: string }>();
  const knobs: {
    reply?: (command: Command, response: object) => object;
    before?: (command: Command) => void;
  } = {};
  const client = clientOverride ?? { send: async (command: Command, options: object) => {
    expect(options).toEqual({});
    calls.push(command);
    knobs.before?.(command);
    const reply = (result: object) => knobs.reply?.(command, { ...meta, ...result }) ?? { ...meta, ...result };
    if (command instanceof GetBucketVersioningCommand) return reply({ Status: 'Enabled' });
    if (command instanceof GetPublicAccessBlockCommand) return reply({ PublicAccessBlockConfiguration: {
      BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true,
    } });
    if (command instanceof GetBucketOwnershipControlsCommand) return reply({ OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] } });
    if (command instanceof GetBucketAclCommand) return reply({ Owner: { ID: aclId }, Grants: [{ Grantee: { Type: 'CanonicalUser', ID: aclId }, Permission: 'FULL_CONTROL' }] });
    if (command instanceof GetBucketPolicyStatusCommand) return reply({ PolicyStatus: { IsPublic: false } });
    if (command instanceof PutObjectCommand) {
      const { Key, Body, IfNoneMatch, CacheControl, ContentType } = command.input;
      if (objects.has(Key!) && IfNoneMatch === '*') throw new S3ServiceException({ name: 'PreconditionFailed', $fault: 'client', $metadata: { httpStatusCode: 412 } });
      const body = Buffer.from(Body as Uint8Array);
      objects.set(Key!, { body, contentType: ContentType!, cacheControl: CacheControl });
      return reply({ VersionId: objectVersions(Key!), ChecksumSHA256: checksum(body) });
    }
    if (!(command instanceof GetObjectCommand)) throw new Error('unregistered native command');
    const { Key, VersionId } = command.input;
    const stored = objects.get(Key!)!;
    expect(VersionId).toBe(objectVersions(Key!));
    return reply({ VersionId, ContentType: stored.contentType, CacheControl: stored.cacheControl,
      ChecksumSHA256: checksum(stored.body), ContentLength: stored.body.length, Body: Readable.from([stored.body]) });
  } } as Sender;
  const copyBuildFile = vi.fn(() => zip());
  const copyBindingsFile = vi.fn(() => { throw new Error('private payload'); });
  const input = inputOverride ?? { copyBuildFile, copyBindingsFile,
    copyBindings: () => ({ ...coordinates, mode: 'closed', revision: approvedRevision }),
  } as unknown as VerifiedPortalDeployInput;
  const scope = { ...coordinates, approvedRevision, pipelineExecutionId: '12345678-1234-1234-1234-123456789012',
    phase: 'initial-closed-static', firstInstallEvidenceId: 'b'.repeat(64), bucket, input, sender: client, stackId } as const;
  const stack = { StackName: 'OrgForgePortal', StackId: stackId, StackStatus: 'CREATE_COMPLETE' as const,
    Outputs: [{ OutputKey: 'ApiOriginPath', OutputValue: '/prod' }, { OutputKey: 'BucketName', OutputValue: bucket }] };
  const verifyCurrent = vi.fn(async (_scope: unknown, _remainingKeys: readonly string[]) => stack);
  return { calls, objects, knobs, scope, stack, copyBuildFile, copyBindingsFile, verifyCurrent,
    publish: (authorized: unknown = { scope, verifyCurrent }) => installInitialPortalStatic(input, client, authorized),
    puts: () => calls.filter((command): command is PutObjectCommand => command instanceof PutObjectCommand).map(({ input }) => input.Key),
  };
}

describe('initial static install (native SDK commands, local versioned fixture)', () => {
  it('publishes only the four retained files, verifies dependencies through EOF and writes the index last', async () => {
    const f = fixture(await retainedBuild());
    const completed: string[] = [];
    f.knobs.reply = (command, result) => {
      if (!(command instanceof GetObjectCommand)) return result;
      const { Key } = command.input;
      return { ...result, Body: Readable.from((async function* () {
        yield files.get(Key!)!;
        completed.push(Key!);
      })()) };
    };
    f.knobs.before = command => {
      if (command instanceof PutObjectCommand) expect(completed).toEqual(keys.slice(0, keys.indexOf(command.input.Key!)));
    };
    const receipts = await f.publish();
    expect(completed).toEqual(keys);
    expect(Object.isFrozen(receipts)).toBe(true);
    expect(receipts).toEqual(keys.map(key => ({ bucket, key, versionId: objectVersions(key),
      checksumSHA256: checksum(files.get(key)!), contentLength: files.get(key)!.length })));
    expect(f.calls.map(command => command.constructor)).toEqual([...preflight, ...keys.flatMap(() => [PutObjectCommand, GetObjectCommand])]);
    expect(f.calls.slice(0, preflight.length).map(command => command.input)).toEqual(preflight.map(() => owner));
    const media = ['text/javascript; charset=utf-8', 'text/css; charset=utf-8', 'image/x-icon', 'text/html; charset=utf-8'];
    expect(f.calls.slice(preflight.length).map(command => command.input)).toEqual(keys.flatMap((key, i) => [
      { ...owner, Key: key, IfNoneMatch: '*', Body: files.get(key), ContentType: media[i], CacheControl: i < 2 ? immutable : 'no-cache',
        ContentLength: files.get(key)!.length, ChecksumSHA256: checksum(files.get(key)!) },
      { ...owner, Key: key, VersionId: objectVersions(key), ChecksumMode: 'ENABLED' },
    ]));
    expect(f.verifyCurrent.mock.calls).toEqual([keys, ...keys.map((_, i) => keys.slice(i))].map(remaining => [f.scope, remaining]));
  });

  it('copies only the exact static ZIP, never the raw bindings or another build file', async () => {
    const f = fixture();
    await expect(f.publish()).resolves.toHaveLength(4);
    expect(f.copyBuildFile.mock.calls).toEqual([['assets/static.zip']]);
    expect(f.copyBindingsFile).not.toHaveBeenCalled();
  });

  it.each([
    ['duplicate', () => zip([...files, [js, files.get(js)!]])],
    ['unsafe member', () => zip([...files].map(([name, body]) => [name === css ? '../' + name : name, body]))],
    ['secondary member', () => zip([...files, ['runtime-config.json', Buffer.from('{}')]])],
    ['unsupported ZIP flags', () => { const bytes = zip(); bytes[6] = 8; return bytes; }],
    ['overflow', () => Buffer.alloc(16 * 1024 * 1024 + 1)],
    ...[
      ['wrong hash', index.replace(js, 'assets/index-not-this-build.js')],
      ['external resource', index.replace('/favicon.ico', 'https://outside.invalid/favicon.ico')],
      ['extra resource', index.replace('</head>', '<link rel="preload" href="/bindings.json"></head>')],
      ['changed base', index.replace('base href="/"', 'base href="//outside.invalid/"')],
    ].map(([name, html]) => [name, () => zip(new Map(files).set('index.html', Buffer.from(html)))] as const),
    ['malformed UTF-8', () => zip(new Map(files).set('index.html', Buffer.from(index.replace('Org Forge Portal', '\u00ff'), 'latin1')))],
  ] as const)('rejects %s before any storage call', async (_label, bytes) => {
    const f = fixture();
    f.copyBuildFile.mockReturnValue(bytes());
    await expect(f.publish()).rejects.toThrow(/^portal static install: invalid-request$/);
    expect(f.calls).toEqual([]);
    expect(f.verifyCurrent).not.toHaveBeenCalled();
  });

  it.each([
    { phase: 'active' }, { bucket: 'arn:aws:s3:::other' }, { homeRegion: 'us-east-1' }, { orgInfraAccountId: '333333333333' },
    { approvedRevision: 'c'.repeat(40) }, { pipelineExecutionId: 'other' }, { firstInstallEvidenceId: 'other' },
    { stackId: stackId.replace('OrgForgePortal/', 'OrgForgePortalEdge/') }, { stackId: stackId.replace('arn:aws:', 'arn:aws-cn:') },
    { stackId: `${stackId}\n` }, { stackId: stackId.replace(homeRegion, 'us-east-1') },
  ])('denies invalid or mismatched run and scope coordinates (%j)', async change => {
    const f = fixture();
    await expect(f.publish({ verifyCurrent: f.verifyCurrent, scope: { ...f.scope, ...change } })).rejects.toThrow(/invalid-request$/);
    expect(f.calls).toEqual([]);
    expect(f.verifyCurrent).not.toHaveBeenCalled();
  });

  it.each(['input', 'sender'] as const)('denies an alternate %s despite equivalent data', async field => {
    const f = fixture();
    await expect(f.publish({ verifyCurrent: f.verifyCurrent, scope: { ...f.scope, [field]: fixture().scope[field] } })).rejects.toThrow(/invalid-request$/);
    expect(f.calls).toEqual([]);
  });

  it.each([
    { StackId: stackId.replace(/678$/, '679') }, { StackName: 'OrgForgePortalEdge' }, { StackStatus: 'UPDATE_IN_PROGRESS' },
    { Outputs: [] }, { Outputs: [{ OutputKey: 'PortalStaticBucketName', OutputValue: bucket }] },
    { Outputs: [{ OutputKey: 'BucketName', OutputValue: `${bucket}\n` }] },
    { Outputs: [{ OutputKey: 'BucketName', OutputValue: 'different-otherwise-valid-bucket' }] },
    { Outputs: Array(2).fill({ OutputKey: 'BucketName', OutputValue: bucket }) },
    { Outputs: [{ OutputKey: 'BucketName', OutputValue: bucket, ExportName: 'unexpected' }] },
  ])('denies stale stack IDs and unregistered, ambiguous or changed outputs (%j)', async change => {
    const f = fixture();
    const verifyCurrent = async () => ({ ...f.stack, ...change });
    await expect(f.publish({ verifyCurrent, scope: f.scope })).rejects.toThrow(/scope-unverified$/);
    expect(f.calls).toEqual([]);
  });

  it.each([js, css, 'index.html'])('does not write %s if current independent approval is lost after preflight', async deniedKey => {
    const f = fixture();
    let reads = 0;
    f.verifyCurrent.mockImplementation(async (_scope, remaining) => {
      if (reads++ > 0 && remaining[0] === deniedKey) throw new Error('private diagnostics');
      return f.stack;
    });
    await expect(f.publish()).rejects.toThrow(/^portal static install: scope-unverified$/);
    expect(f.puts()).toEqual(keys.slice(0, keys.indexOf(deniedKey)));
  });

  it('requires independent absence of history for even the last key before any write', async () => {
    const f = fixture();
    const verifyCurrent = async (_scope: unknown, remaining: readonly string[]) => {
      // This is an independently discovered delete marker, invisible to the conditional PUT check.
      if (remaining.includes('index.html')) return undefined;
      return f.stack;
    };
    await expect(f.publish({ scope: f.scope, verifyCurrent })).rejects.toThrow(/scope-unverified$/);
    expect(f.calls).toEqual([]);
  });

  it.each([
    [GetBucketVersioningCommand, { Status: 'Suspended' }],
    [GetBucketVersioningCommand, { $metadata: { httpStatusCode: 403 } }],
    [GetPublicAccessBlockCommand, { PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true } }],
    [GetBucketOwnershipControlsCommand, { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerPreferred' }] } }],
    [GetBucketAclCommand, { Grants: [{ Grantee: { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }, Permission: 'READ' }] }],
    [GetBucketPolicyStatusCommand, { PolicyStatus: { IsPublic: true } }],
    [GetBucketPolicyStatusCommand, { PolicyStatus: {} }],
  ] as const)('denies bucket protection failures (%j)', async (replyTo, change) => {
    const f = fixture();
    f.knobs.reply = (command, result) => command instanceof replyTo ? { ...result, ...change } : result;
    await expect(f.publish()).rejects.toThrow(/bucket-unverified$/);
    expect(f.puts()).toEqual([]);
  });

  it.each(['conflict', 'lost PUT reply', 'null version'])('stops without adoption or a partial receipt on a second-key %s', async problem => {
    const f = fixture();
    if (problem === 'conflict') f.objects.set(css, { body: Buffer.from('existing, do not adopt'), contentType: 'text/css' });
    f.knobs.reply = (command, result) => {
      if (!(command instanceof PutObjectCommand) || command.input.Key !== css) return result;
      if (problem === 'lost PUT reply') throw new Error('native private diagnostics');
      return { ...result, VersionId: 'null' };
    };
    await expect(f.publish()).rejects.toThrow(/^portal static install: write-uncertain$/);
    expect(f.puts()).toEqual([js, css]);
    expect(f.calls.filter(command => command instanceof GetObjectCommand).map(command => command.input.Key)).toEqual([js]);
    if (problem === 'conflict') expect(f.objects.get(css)?.body.toString()).toBe('existing, do not adopt');
  });

  it.each([{ VersionId: 'other' }, { ContentType: 'application/octet-stream' }, { CacheControl: 'no-cache' }, { ContentLength: 100_000 },
    { WebsiteRedirectLocation: 'https://outside.invalid/' }, { ContentDisposition: 'attachment' }])(
    'rejects wrong version or storage headers even with matching bytes (%j)', async change => {
      const f = fixture();
      const body = Readable.from([files.get(css)!]);
      f.knobs.reply = (command, result) => command instanceof GetObjectCommand && command.input.Key === css
        ? { ...result, ...change, Body: body } : result;
      await expect(f.publish()).rejects.toThrow(/^portal static install: readback-failed$/);
      expect(f.puts()).toEqual([js, css]);
      expect(body.destroyed).toBe(true);
    },
  );
});

describe('initial static install on the pinned SDK middleware stack (no network)', () => {
  it.each([500, 301])('contains a native HTTP %s to one PUT and redacts the SDK command logger', async statusCode => {
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const puts: Record<string, string>[] = [];
    const documents: Record<string, string> = {
      versioning: '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
      publicAccessBlock: '<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls><IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy><RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>',
      ownershipControls: '<OwnershipControls><Rule><ObjectOwnership>BucketOwnerEnforced</ObjectOwnership></Rule></OwnershipControls>',
      acl: `<AccessControlPolicy><Owner><ID>${aclId}</ID></Owner><AccessControlList><Grant><Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser"><ID>${aclId}</ID></Grantee><Permission>FULL_CONTROL</Permission></Grant></AccessControlList></AccessControlPolicy>`,
      policyStatus: '<PolicyStatus><IsPublic>false</IsPublic></PolicyStatus>',
    };
    const client = new S3Client({ region: homeRegion, credentials: { accessKeyId: 'fixture-only', secretAccessKey: 'fixture-only' },
      maxAttempts: 3, cacheMiddleware: true, followRegionRedirects: true, logger,
      requestHandler: { handle: async ({ method, query, headers }: { method: string; query: Record<string, unknown>; headers: Record<string, string> }) => {
        if (method === 'PUT') {
          puts.push(headers);
          const code = statusCode === 500 ? 'InternalError' : 'PermanentRedirect';
          return { response: { statusCode, headers: { 'x-amz-bucket-region': 'us-east-1' },
            body: Readable.from([`<Error><Code>${code}</Code><Message>private native diagnostics</Message></Error>`]) } };
        }
        const name = Object.keys(query ?? {}).find(key => Object.hasOwn(documents, key));
        if (!name) throw new Error('unexpected SDK request');
        return { response: { statusCode: 200, headers: {}, body: Readable.from([documents[name]]) } };
      } },
    });
    await expect(fixture(undefined, client).publish()).rejects.toThrow(/^portal static install: write-uncertain$/);
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ 'x-amz-expected-bucket-owner': orgInfraAccountId, 'if-none-match': '*',
      'cache-control': immutable, 'content-type': 'text/javascript; charset=utf-8', 'x-amz-checksum-sha256': checksum(files.get(js)!) });
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    await client.send(new GetBucketVersioningCommand(owner));
    expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ commandName: 'GetBucketVersioningCommand' }));
  });
});
