import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import { basename, dirname, posix } from 'node:path';
import { portalDeployArtifactSizeLimit, portalDeployReadScopeId, type PortalDeployArtifactReader } from './deploy-input.js';
import {
  verifyPortalPipelineDeployInput, type PortalPipelineDeployInputPin, type PortalPipelineProvenanceClients,
  type VerifiedPortalPipelineDeployInput,
} from './pipeline-provenance.js';

type LocalScope = { rootPath: string; readScopeId: string };
export type PortalLocalDeployRoots = {
  build: LocalScope;
  bindings: LocalScope;
  /** Pin whenever present on the host. The original source is not a readable artifact scope. */
  primarySourceRoot?: string;
};

type Stamp = { path: string; stat: BigIntStats };
type Root = { ancestors: Stamp[]; own: Stamp };
type Kind = PortalDeployArtifactReader['metadata']['kind'];
const MAX_DIRECTORY_ENTRIES = 16_384;

function requireLocal(condition: unknown): asserts condition {
  if (!condition) throw new Error('local artifact filesystem check failed');
}

function checkRootSpelling(path: unknown): asserts path is string {
  requireLocal(typeof path === 'string' && path.length <= 4096 && Buffer.byteLength(path) <= 4096 &&
    path.startsWith('/') && !/[\\\x00-\x1f\x7f\uFFFD\uD800-\uDFFF]/u.test(path) &&
    path.slice(1).split('/').every((part) => part !== '' && part !== '.' && part !== '..'));
}

// realpath alone may echo a case-folded or normalized lookup. Require an exact directory entry
// and bound the scan (including on an unexpectedly large directory); never readdir the whole tree.
async function checkExactEntry(path: string): Promise<void> {
  const name = basename(path);
  const dir = await fs.opendir(dirname(path), { bufferSize: 32 });
  try {
    for (let i = 0; i < MAX_DIRECTORY_ENTRIES; i++) {
      const entry = await dir.read();
      if (!entry) break;
      if (entry.name === name) return;
    }
    requireLocal(false);
  } finally { await dir.close(); }
}

async function directoryStamp(path: string): Promise<Stamp> {
  const stat = await fs.lstat(path, { bigint: true });
  requireLocal(stat.isDirectory()); // lstat never accepts a directory symlink
  if (path !== '/') await checkExactEntry(path);
  return { path, stat };
}

async function captureRoot(path: string): Promise<Root> {
  const ancestors = [await directoryStamp('/')];
  const parts = path.slice(1).split('/');
  let current = '';
  for (const part of parts.slice(0, -1)) {
    current += `/${part}`;
    ancestors.push(await directoryStamp(current));
  }
  return { ancestors, own: await directoryStamp(path) };
}

function sameNode(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}

function sameStamp(a: BigIntStats, b: BigIntStats): boolean {
  return sameNode(a, b) && a.size === b.size && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function checkRoots(roots: readonly Root[]): Promise<void> {
  for (const { ancestors, own } of roots) {
    // Directory identity above a private root is relevant, unrelated writes in a shared parent are not.
    for (const { path, stat } of ancestors) requireLocal(sameNode(stat, await fs.lstat(path, { bigint: true })));
    requireLocal(sameStamp(own.stat, await fs.lstat(own.path, { bigint: true })));
  }
}

function makeReader(root: Root, roots: readonly Root[], kind: Kind, readScopeId: string, customTemplates: boolean): PortalDeployArtifactReader {
  return Object.freeze({
    metadata: Object.freeze({ kind, immutableId: readScopeId }),
    async readFile(member: string, maxBytes: number) {
      try {
        const registryLimit = portalDeployArtifactSizeLimit(kind, member, customTemplates);
        requireLocal(registryLimit !== undefined && Number.isSafeInteger(maxBytes) && maxBytes > 0);
        const limit = BigInt(Math.min(registryLimit, maxBytes));
        await checkRoots(roots);
        const path = posix.join(root.own.path, member); // member is already an exact allowlist match
        const parentPath = dirname(path);
        // Registry members are at the root or exactly one level down in templates/ or assets/.
        requireLocal(parentPath === root.own.path || dirname(parentPath) === root.own.path);
        const parent = parentPath === root.own.path ? undefined : await directoryStamp(parentPath);
        requireLocal(!parent || parent.stat.dev === root.own.stat.dev);
        const before = await fs.lstat(path, { bigint: true });
        requireLocal(before.isFile() && before.nlink === 1n && before.dev === root.own.stat.dev && before.size > 0n && before.size <= limit);
        await checkExactEntry(path);

        // NOFOLLOW closes the final symlink window; NONBLOCK avoids a blocking FIFO open if the
        // host violates quiescence. The FD, not the pathname, controls the read and its allocation.
        const fd = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = await fd.stat({ bigint: true });
          requireLocal(sameStamp(before, opened));
          const bytes = new Uint8Array(Number(opened.size));
          const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
          requireLocal(bytesRead === bytes.length);
          await checkRoots(roots);
          if (parent) requireLocal(sameStamp(parent.stat, await fs.lstat(parent.path, { bigint: true })));
          requireLocal(sameStamp(opened, await fs.lstat(path, { bigint: true })) && sameStamp(opened, await fd.stat({ bigint: true })));
          return bytes;
        } finally { await fd.close(); }
      } catch { throw new Error('unreadable local portal artifact'); }
    },
  });
}

/**
 * For an authenticated host adapter only. The adapter must pin each root and its scope ID to the
 * authenticated input, and keep the ordinary local filesystem roots private and quiescent (including
 * stable ancestors/mounts) for verification. These checks are not a sandbox against concurrent writers
 * or namespace/mount tricks. Paths and IDs by themselves authenticate nothing and are not ZIP versions.
 */
export async function createPortalLocalDeployReaders(
  roots: PortalLocalDeployRoots,
  customTemplates: boolean,
): Promise<Readonly<{ build: PortalDeployArtifactReader; bindings: PortalDeployArtifactReader }>> {
  try {
    requireLocal((process.platform === 'linux' || process.platform === 'darwin') && typeof customTemplates === 'boolean' &&
      constants.O_NOFOLLOW > 0 && constants.O_NONBLOCK > 0);
    const { build: { rootPath: buildPath, readScopeId: buildId }, bindings: { rootPath: bindingsPath, readScopeId: bindingsId }, primarySourceRoot } = roots;
    requireLocal(portalDeployReadScopeId.safeParse(buildId).success && portalDeployReadScopeId.safeParse(bindingsId).success && buildId !== bindingsId);
    checkRootSpelling(buildPath);
    checkRootSpelling(bindingsPath);
    if (primarySourceRoot !== undefined) checkRootSpelling(primarySourceRoot);
    const [build, bindings, ...source] = await Promise.all([
      captureRoot(buildPath), captureRoot(bindingsPath), ...(primarySourceRoot === undefined ? [] : [captureRoot(primarySourceRoot)]),
    ]);
    const captured = [build, bindings, ...source];
    for (const left of captured) for (const right of captured) {
      requireLocal(left === right || ![...right.ancestors, right.own].some(({ stat }) => sameNode(stat, left.own.stat)));
    }
    await checkRoots(captured);
    return Object.freeze({ build: makeReader(build, captured, 'build', buildId, customTemplates),
      bindings: makeReader(bindings, captured, 'bindings', bindingsId, customTemplates) });
  } catch { throw new Error('invalid local portal artifact scopes'); }
}

/** No path discovery, AWS client construction, fallback or publication. Returns the verifier's retained copies only. */
export async function verifyPortalLocalPipelineDeployInput(
  trustedPin: PortalPipelineDeployInputPin,
  clients: PortalPipelineProvenanceClients,
  roots: PortalLocalDeployRoots & { primarySourceRoot: string },
): Promise<VerifiedPortalPipelineDeployInput> {
  // The verified pipeline graph always has an original primary source input.
  const primarySourceRoot = roots?.primarySourceRoot;
  if (typeof primarySourceRoot !== 'string') throw new Error('invalid local portal artifact scopes');
  const pin = { ...trustedPin };
  const { build, bindings } = await createPortalLocalDeployReaders({
    build: roots.build, bindings: roots.bindings, primarySourceRoot,
  }, pin.customTemplates);
  return verifyPortalPipelineDeployInput(pin, clients, build, bindings);
}
