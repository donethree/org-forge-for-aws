import { z } from 'zod';
import type { PortalDeploymentBindings } from './contracts.js';
import { assertPortalStoreZip } from './release-store-zip.js';
import {
  assertPortalArtifactDigest, PORTAL_BASE_TEMPLATES, PORTAL_CUSTOM_TEMPLATES, PORTAL_ZIP_PATHS,
  portalReleaseExpectedSchema, validatePortalReleaseEnvelopes,
} from './release.js';

export const portalDeployReadScopeId = z.string().min(1).max(512)
  .refine((value) => !/[^\x21-\x7e]/.test(value) && value.toLowerCase() !== 'null');
const readerMetadata = z.strictObject({ kind: z.enum(['build', 'bindings']), immutableId: portalDeployReadScopeId });
const invocation = portalReleaseExpectedSchema.extend({
  customTemplates: z.boolean(), buildArtifactId: portalDeployReadScopeId, bindingsArtifactId: portalDeployReadScopeId,
});

/** Only a trusted adapter can associate this metadata with a specific immutable artifact instance. */
export type PortalDeployArtifactReader = {
  metadata: z.infer<typeof readerMetadata>;
  /** Read one scoped file, stopping before reading/allocating beyond maxBytes. No fallback or path resolution outside this artifact. */
  readFile(path: string, maxBytes: number): Promise<Uint8Array | undefined>;
};

export type VerifiedPortalDeployInput = Readonly<{
  copyBuildFile(path: string): Uint8Array;
  copyBindingsFile(): Uint8Array;
  copyBindings(): PortalDeploymentBindings;
}>;

const MiB = 1024 * 1024;
// Every base phase, including payer-closed, is required and keeps the same per-template limit.
const buildLimits = new Map<string, number>([
  ['release.json', 16 * 1024], [PORTAL_ZIP_PATHS.auth, 8 * MiB], [PORTAL_ZIP_PATHS.static, 16 * MiB], [PORTAL_ZIP_PATHS.python, 64 * MiB],
  ...Object.values(PORTAL_BASE_TEMPLATES).map((path) => [path, MiB] as const),
]);
const customBuildPaths = new Set<string>(Object.values(PORTAL_CUSTOM_TEMPLATES));

/** Exact registry; never normalize a member name or deduce a limit from its suffix. */
export function portalDeployArtifactSizeLimit(
  kind: PortalDeployArtifactReader['metadata']['kind'], path: string, customTemplates: boolean,
): number | undefined {
  if (kind === 'bindings') return path === 'bindings.json' ? MiB : undefined;
  return buildLimits.get(path) ?? (customTemplates && customBuildPaths.has(path) ? MiB : undefined);
}

async function snapshot(reader: PortalDeployArtifactReader, path: string, maxBytes: number): Promise<Uint8Array> {
  let bytes: Uint8Array | undefined;
  try { bytes = await reader.readFile(path, maxBytes); } catch { throw new Error(`unreadable portal artifact: ${path}`); }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) throw new Error(`unreadable portal artifact: ${path}`);
  if (bytes.byteLength > maxBytes) throw new Error(`portal artifact exceeds size limit: ${path}`);
  return new Uint8Array(bytes); // Buffer.slice() or subarray() would alias reader-owned storage.
}

function parseJson(bytes: Uint8Array, path: string): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new Error(`invalid portal JSON: ${path}`); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * All pins, including the custom registry choice, come from the trusted invocation, not either file set.
 * The returned copies attest only to package consistency, not provenance, closure, ownership, or authority to deploy.
 */
export async function verifyPortalDeployInput(
  expected: z.infer<typeof invocation>,
  build: PortalDeployArtifactReader,
  bound: PortalDeployArtifactReader,
): Promise<VerifiedPortalDeployInput> {
  const pins = invocation.safeParse(expected);
  if (!pins.success) throw new Error('invalid portal revision, expected coordinates, or artifact identities');
  const { customTemplates, buildArtifactId, bindingsArtifactId, ...releaseExpected } = pins.data;
  if (releaseExpected.approvedRevision !== releaseExpected.actualInputRevision) throw new Error('portal source revision mismatch');
  const buildMetadata = readerMetadata.safeParse(build.metadata);
  const bindingsMetadata = readerMetadata.safeParse(bound.metadata);
  if (buildArtifactId === bindingsArtifactId || !buildMetadata.success || !bindingsMetadata.success ||
      buildMetadata.data.kind !== 'build' || buildMetadata.data.immutableId !== buildArtifactId ||
      bindingsMetadata.data.kind !== 'bindings' || bindingsMetadata.data.immutableId !== bindingsArtifactId) {
    throw new Error('portal artifact identity mismatch');
  }

  const releaseFile = await snapshot(build, 'release.json', portalDeployArtifactSizeLimit('build', 'release.json', customTemplates)!);
  const bindingsFile = await snapshot(bound, 'bindings.json', portalDeployArtifactSizeLimit('bindings', 'bindings.json', customTemplates)!);
  const { manifest, bindings } = validatePortalReleaseEnvelopes(
    parseJson(releaseFile, 'release.json'), parseJson(bindingsFile, 'bindings.json'), releaseExpected,
  );
  if ((manifest.templates.custom !== undefined) !== customTemplates) throw new Error('portal approved custom template registry mismatch');

  const files = new Map([['release.json', releaseFile]]);
  for (const { path, sha256 } of manifest.artifacts) {
    const limit = portalDeployArtifactSizeLimit('build', path, customTemplates);
    if (limit === undefined) throw new Error('unexpected portal artifact path');
    const bytes = await snapshot(build, path, limit);
    assertPortalArtifactDigest(path, sha256, bytes);
    if (path === PORTAL_ZIP_PATHS.auth || path === PORTAL_ZIP_PATHS.python || path === PORTAL_ZIP_PATHS.static) {
      assertPortalStoreZip(path, bytes);
    } else {
      const template = parseJson(bytes, path);
      if (!isObject(template) || !isObject(template.Resources) || !Object.keys(template.Resources).length) {
        throw new Error(`invalid portal template: ${path}`);
      }
    }
    files.set(path, bytes);
  }
  return Object.freeze({
    copyBuildFile(path: string) {
      const bytes = files.get(path);
      if (!bytes) throw new Error('portal Build file was not verified');
      return new Uint8Array(bytes);
    },
    copyBindingsFile: () => new Uint8Array(bindingsFile),
    copyBindings: () => structuredClone(bindings),
  });
}
