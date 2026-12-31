import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { verifyPortalDeployInput, type PortalDeployArtifactReader } from '../lib/portal/deploy-input.js';

const coordinates = { installationId: 'org-forge:111111111111:o-fixture', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2' };
const revision = '1'.repeat(40);
const base = {
  regionalClosed: 'templates/regional-closed.json', regionalBoundClosed: 'templates/regional-bound-closed.json',
  regionalPayerClosed: 'templates/regional-payer-closed.json',
  regionalDefault: 'templates/regional-default.json', edgeDefault: 'templates/edge-default.json',
  managementReaders: 'templates/management-readers.json',
};
const custom = {
  zone: 'templates/zone.json', certificate: 'templates/certificate.json', edgeStaged: 'templates/edge-staged.json',
  edgeActive: 'templates/edge-active.json', regionalCustom: 'templates/regional-custom.json',
};
const staticFiles = ['assets/index-Ab1.css', 'assets/index-Ab1.js', 'favicon.ico', 'index.html'];
const pythonFiles = [
  'portal_api/__init__.py', 'portal_api/cost_reader.py', 'portal_api/init.py', 'portal_api/main.py',
  'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so', 'run.sh',
];

// Synthetic ZIP32 STORE fixture; offsets below are from the format, not the verifier.
function zip(names: string[], content = Buffer.from('fixture')) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const name of [...names].sort()) {
    const path = Buffer.from(name, 'ascii');
    const file = Buffer.alloc(30);
    file.writeUInt32LE(0x04034b50);
    file.writeUInt16LE(20, 4);
    file.writeUInt16LE(33, 12);
    file.writeUInt32LE(crc32(content), 14);
    file.writeUInt32LE(content.length, 18);
    file.writeUInt32LE(content.length, 22);
    file.writeUInt16LE(path.length, 26);
    const member = Buffer.alloc(46);
    member.writeUInt32LE(0x02014b50);
    member.writeUInt16LE(0x0314, 4);
    file.copy(member, 6, 4, 30);
    member.writeUInt32LE((name === 'run.sh' ? 0o100755 : 0o100644) * 0x10000, 38);
    member.writeUInt32LE(offset, 42);
    local.push(file, path, content);
    central.push(member, path);
    offset += file.length + path.length + content.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function fixture(withCustom = false) {
  const expected = {
    ...coordinates, approvedRevision: revision, actualInputRevision: revision, customTemplates: withCustom,
    buildArtifactId: 'pinned-build-v1', bindingsArtifactId: 'pinned-bindings-v1',
  };
  const templates = { ...base, ...(withCustom ? { custom: { ...custom } } : {}) };
  const files = new Map<string, Buffer>([...Object.values(base), ...(withCustom ? Object.values(custom) : [])]
    .map((path) => [path, Buffer.from(' { "Resources": { "Fixture": { "Type":"AWS::CloudFormation::WaitConditionHandle" } } }\n')]));
  files.set('assets/auth.zip', zip(['index.cjs']));
  files.set('assets/static.zip', zip(staticFiles));
  files.set('assets/python.zip', zip(pythonFiles));
  const bindings = { ...coordinates, version: 1, mode: 'closed', ownedStacks: {}, revision, data: {
    version: 1, managementAccountId: '111111111111', orgInfraAccountId: coordinates.orgInfraAccountId, homeRegion: coordinates.homeRegion,
    organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
    projects: [{ key: 'sample', name: 'sample', environments: [] }], projectPipelines: [],
  } };
  const buildReads: string[] = [];
  const bindingsReads: string[] = [];
  const release = () => ({ ...coordinates, version: 1, revision, templates,
    artifacts: Array.from(files, ([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })),
  });
  const build: PortalDeployArtifactReader = {
    metadata: { kind: 'build', immutableId: 'pinned-build-v1' },
    async readFile(path, maxBytes) {
      buildReads.push(path);
      const bytes = path === 'release.json' ? json(release()) : files.get(path);
      expect(maxBytes).toBeGreaterThanOrEqual(bytes?.length ?? 1);
      return bytes;
    },
  };
  const bound: PortalDeployArtifactReader = {
    metadata: { kind: 'bindings', immutableId: 'pinned-bindings-v1' },
    async readFile(path, maxBytes) {
      bindingsReads.push(path);
      expect(path).toBe('bindings.json');
      const bytes = json(bindings);
      expect(maxBytes).toBeGreaterThanOrEqual(bytes.length);
      return bytes;
    },
  };
  return { expected, build, bound, files, release, bindings, buildReads, bindingsReads };
}

const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

describe('portal deploy input handoff', () => {
  it.each([false, true])('retains exactly the verified bytes, read once in their own scopes (custom: %s)', async (withCustom) => {
    const { expected, build, bound, files, release, bindings, buildReads, bindingsReads } = fixture(withCustom);
    const bytes = new Map<string, Buffer>(Array.from(files, ([path, value]) => [path, Buffer.from(value)]));
    bytes.set('release.json', json(release()));
    const bindingOriginal = json(bindings);
    // The readers may return subviews of a scratch buffer reused at the next read.
    const scratch = Buffer.alloc(16 * 1024);
    const readIntoScratch = (value: Uint8Array) => {
      scratch.fill(0);
      scratch.set(value, 13);
      return scratch.subarray(13, 13 + value.length);
    };
    const readBuild = build.readFile;
    build.readFile = async (...args) => readIntoScratch((await readBuild(...args))!);
    const readBindings = bound.readFile;
    bound.readFile = async (...args) => readIntoScratch((await readBindings(...args))!);

    const verified = await verifyPortalDeployInput(expected, build, bound);
    scratch.fill(0);
    for (const [path, original] of bytes) {
      const copy = verified.copyBuildFile(path);
      expect(Buffer.from(copy)).toEqual(original);
      new Uint8Array(copy.buffer).fill(0);
      expect(Buffer.from(verified.copyBuildFile(path))).toEqual(original);
    }
    verified.copyBindingsFile().fill(0);
    expect(Buffer.from(verified.copyBindingsFile())).toEqual(bindingOriginal);
    verified.copyBindings().data.projects[0].environments = [];
    verified.copyBindings().data.projects[0].name = 'changed';
    expect(verified.copyBindings()).toEqual(bindings);
    expect(() => verified.copyBuildFile('bindings.json')).toThrow(/not verified/i);
    expect(() => verified.copyBuildFile('assets/../release.json')).toThrow(/not verified/i);
    expect([...buildReads].sort()).toEqual([...bytes.keys()].sort());
    expect(bindingsReads).toEqual(['bindings.json']);
  });

  it.each(['swapped', 'other build', 'other bindings', 'same identity', 'mutable sentinel'])(
    'rejects %s reader identities before reading either scope', async (bad) => {
      const { expected, build, bound, buildReads, bindingsReads } = fixture();
      if (bad === 'other build') build.metadata.immutableId = 'pinned-build-v2';
      if (bad === 'other bindings') bound.metadata.immutableId = 'pinned-bindings-v2';
      if (bad === 'same identity') bound.metadata.immutableId = expected.bindingsArtifactId = expected.buildArtifactId;
      if (bad === 'mutable sentinel') build.metadata.immutableId = expected.buildArtifactId = 'null';
      await expect(verifyPortalDeployInput(expected, bad === 'swapped' ? bound : build, bad === 'swapped' ? build : bound))
        .rejects.toThrow(/artifact identit/i);
      expect([...buildReads, ...bindingsReads]).toEqual([]);
    },
  );

  it.each(['bad coordinates', 'foreign coordinates', 'different source', 'different build', 'different bindings', 'missing data',
    'foreign data', 'active binding', 'asserted ownership', 'embedded identity', 'partial registry', 'foreign path', 'unexpected custom', 'missing custom', 'legacy release', 'missing payer template artifact'])(
    'rejects %s before any template or ZIP read', async (bad) => {
      const { expected, build, bound, bindings, release, buildReads } = fixture(bad === 'unexpected custom' || bad === 'partial registry');
      const manifest = release();
      const { data, ...noData } = bindings;
      const nextRevision = '2'.repeat(40);
      let changedBindings: unknown = bindings;
      if (bad === 'bad coordinates') expected.orgInfraAccountId = '22222222222';
      if (bad === 'foreign coordinates') manifest.orgInfraAccountId = '333333333333';
      if (bad === 'different source') expected.actualInputRevision = nextRevision;
      if (bad === 'different build') manifest.revision = nextRevision;
      if (bad === 'different bindings') bindings.revision = nextRevision;
      if (bad === 'missing data') changedBindings = noData;
      if (bad === 'foreign data') data.managementAccountId = '333333333333';
      if (bad === 'active binding') bindings.mode = 'active';
      if (bad === 'asserted ownership') bindings.ownedStacks = { forged: 'owner' };
      if (bad === 'embedded identity') changedBindings = { ...bindings, immutableId: expected.bindingsArtifactId };
      if (bad === 'partial registry') delete (manifest.templates.custom as Partial<typeof custom>).zone;
      if (bad === 'legacy release') delete (manifest.templates as Partial<typeof base>).regionalPayerClosed;
      if (bad === 'legacy release' || bad === 'missing payer template artifact') {
        manifest.artifacts = manifest.artifacts.filter(({ path }) => path !== base.regionalPayerClosed);
      }
      if (bad === 'foreign path') manifest.artifacts[0].path = 'templates/../release.json';
      if (bad === 'unexpected custom') expected.customTemplates = false;
      if (bad === 'missing custom') expected.customTemplates = true;
      const readBuild = build.readFile;
      build.readFile = (path, maxBytes) => path === 'release.json' ? Promise.resolve(json(manifest)) : readBuild(path, maxBytes);
      bound.readFile = async () => json(changedBindings);
      await expect(verifyPortalDeployInput(expected, build, bound)).rejects.toThrow(bad === 'missing payer template artifact'
        ? /missing required portal artifacts/i : /coordinates|coordinate|revision|closed|registry|artifact path/i);
      expect(buildReads).toEqual([]);
    },
  );

  it.each([
    ['build', 'release.json', 16 * 1024], ['bindings', 'bindings.json', 1024 * 1024],
    ['build', 'templates/regional-closed.json', 1024 * 1024], ['build', 'assets/auth.zip', 8 * 1024 * 1024],
    ['build', 'templates/regional-payer-closed.json', 1024 * 1024],
    ['build', 'assets/static.zip', 16 * 1024 * 1024], ['build', 'assets/python.zip', 64 * 1024 * 1024],
  ] as const)('caps the %s read of %s before private copying', async (scope, target, limit) => {
    const { expected, build, bound } = fixture();
    const reader = scope === 'build' ? build : bound;
    const read = reader.readFile;
    let requested: number | undefined;
    reader.readFile = async (path, maxBytes) => {
      if (path !== target) return read(path, maxBytes);
      requested = maxBytes;
      return new Uint8Array(limit + 1);
    };
    await expect(verifyPortalDeployInput(expected, build, bound)).rejects.toThrow(/size limit/i);
    expect(requested).toBe(limit);
  });

  it.each(['unavailable last asset', 'digest mismatch', 'payer template digest mismatch', 'malformed template', 'malformed UTF-8', 'non-object template'])(
    'returns no handoff on %s and does not echo provider/payload details', async (bad) => {
      const { expected, build, bound, files } = fixture();
      const lastPath = 'assets/python.zip';
      const detail = 'private provider diagnostic';
      if (bad === 'malformed template') files.set(base.regionalClosed, Buffer.from(`{ ${detail}`));
      if (bad === 'malformed UTF-8') files.set(base.regionalClosed, Buffer.concat([Buffer.from('{"Resources":{"X":"'), Buffer.from([0xff]), Buffer.from('"}}')]));
      if (bad === 'non-object template') files.set(base.regionalClosed, Buffer.from('[]'));
      const read = build.readFile;
      build.readFile = async (path, maxBytes) => {
        if (path === lastPath && bad === 'unavailable last asset') throw new Error(detail);
        if (path === lastPath && bad === 'digest mismatch') return zip([...pythonFiles, 'forged.py']);
        if (path === base.regionalPayerClosed && bad === 'payer template digest mismatch') return Buffer.from('private provider diagnostic');
        return read(path, maxBytes);
      };
      const verification = verifyPortalDeployInput(expected, build, bound);
      await expect(verification).rejects.toThrow(/unreadable|digest|template/i);
      await expect(verification).rejects.not.toThrow(detail);
    },
  );

  it.each([
    ['truncated ZIP', 'auth', (bytes: Buffer) => bytes.subarray(0, -1)],
    ['trailing data', 'auth', (bytes: Buffer) => Buffer.concat([bytes, Buffer.from([0])])],
    ['compressed/marked header', 'auth', (bytes: Buffer) => { bytes.writeUInt16LE(8, 8); return bytes; }],
    ['CRC mismatch', 'auth', (bytes: Buffer) => { bytes[39] ^= 1; return bytes; }],
    ['local name disagreement', 'auth', (bytes: Buffer) => { bytes[30] = 0x61; return bytes; }],
    ['symlink mode', 'auth', (bytes: Buffer) => { bytes.writeUInt32LE(0xa1ff0000, bytes.readUInt32LE(bytes.length - 6) + 38); return bytes; }],
    ['out-of-range central offset', 'auth', (bytes: Buffer) => { bytes.writeUInt32LE(0xffffffff, bytes.length - 6); return bytes; }],
    ['out-of-range member offset', 'auth', (bytes: Buffer) => { bytes.writeUInt32LE(0xffffffff, bytes.readUInt32LE(bytes.length - 6) + 42); return bytes; }],
    ['traversal', 'python', () => zip([...pythonFiles, 'portal_api/../bypass.py'])],
    ['case collision', 'python', () => zip([...pythonFiles, 'PORTAL_API/extra.py'])],
    ['file/directory collision', 'python', () => zip([...pythonFiles, 'portal_api'])],
    ['duplicate name', 'python', () => zip([...pythonFiles, 'run.sh'])],
    ['too many implicit directories', 'python', () => zip([...pythonFiles, ...Array.from({ length: 11_000 }, (_, i) => `lib-${i}/module.py`)])],
    ['missing Python reader', 'python', () => zip(pythonFiles.filter((name) => name !== 'portal_api/cost_reader.py'))],
    ['extra public member', 'static', () => zip([...staticFiles, 'runtime-config.json'])],
    ['missing stylesheet', 'static', () => zip(staticFiles.filter((name) => !name.endsWith('.css')))],
    ['extra auth member', 'auth', () => zip(['data.js', 'index.cjs'])],
    ['empty auth entrypoint', 'auth', () => zip(['index.cjs'], Buffer.alloc(0))],
  ] as const)('rejects digest-consistent ZIP with %s', async (_bad, kind, modify) => {
    const { expected, build, bound, files } = fixture();
    const path = `assets/${kind}.zip`;
    files.set(path, modify(files.get(path)!));
    await expect(verifyPortalDeployInput(expected, build, bound)).rejects.toThrow(`invalid portal ZIP: ${path}`);
  });
});
