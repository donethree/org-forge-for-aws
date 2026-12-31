import { createHash } from 'node:crypto';
import { z } from 'zod';
import { closedPortalBindingDataSchema } from './binding-data.js';
import type { PortalDeploymentBindings, PortalReleaseManifest } from './contracts.js';

export const portalReleaseRevisionSchema = z.string().regex(/^[0-9a-f]{40}$/);
export const portalReleaseCoordinatesSchema = z.strictObject({
  installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/),
  orgInfraAccountId: z.string().regex(/^\d{12}$/),
  homeRegion: z.string().regex(/^[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+$/),
});
export const PORTAL_BASE_TEMPLATES = Object.freeze({
  regionalClosed: 'templates/regional-closed.json',
  regionalBoundClosed: 'templates/regional-bound-closed.json',
  regionalPayerClosed: 'templates/regional-payer-closed.json',
  regionalDefault: 'templates/regional-default.json',
  edgeDefault: 'templates/edge-default.json',
  managementReaders: 'templates/management-readers.json',
} as const);
export const PORTAL_CUSTOM_TEMPLATES = Object.freeze({
  zone: 'templates/zone.json',
  certificate: 'templates/certificate.json',
  edgeStaged: 'templates/edge-staged.json',
  edgeActive: 'templates/edge-active.json',
  regionalCustom: 'templates/regional-custom.json',
} as const);
export const PORTAL_ZIP_PATHS = Object.freeze({
  auth: 'assets/auth.zip',
  python: 'assets/python.zip',
  static: 'assets/static.zip',
} as const);

const templates = z.strictObject({
  regionalClosed: z.literal(PORTAL_BASE_TEMPLATES.regionalClosed),
  regionalBoundClosed: z.literal(PORTAL_BASE_TEMPLATES.regionalBoundClosed),
  regionalPayerClosed: z.literal(PORTAL_BASE_TEMPLATES.regionalPayerClosed),
  regionalDefault: z.literal(PORTAL_BASE_TEMPLATES.regionalDefault),
  edgeDefault: z.literal(PORTAL_BASE_TEMPLATES.edgeDefault),
  managementReaders: z.literal(PORTAL_BASE_TEMPLATES.managementReaders),
  custom: z.strictObject({
    zone: z.literal(PORTAL_CUSTOM_TEMPLATES.zone),
    certificate: z.literal(PORTAL_CUSTOM_TEMPLATES.certificate),
    edgeStaged: z.literal(PORTAL_CUSTOM_TEMPLATES.edgeStaged),
    edgeActive: z.literal(PORTAL_CUSTOM_TEMPLATES.edgeActive),
    regionalCustom: z.literal(PORTAL_CUSTOM_TEMPLATES.regionalCustom),
  }).optional(),
});
const maxArtifacts = Object.keys(PORTAL_BASE_TEMPLATES).length + Object.keys(PORTAL_CUSTOM_TEMPLATES).length + Object.keys(PORTAL_ZIP_PATHS).length;
const entries = z.array(z.strictObject({ path: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })).max(maxArtifacts);
const releaseSchema = portalReleaseCoordinatesSchema.extend({ version: z.literal(1), revision: portalReleaseRevisionSchema, templates, artifacts: entries });
const bindingsSchema = portalReleaseCoordinatesSchema.extend({
  version: z.literal(1), revision: portalReleaseRevisionSchema, mode: z.literal('closed'), ownedStacks: z.strictObject({}),
  data: closedPortalBindingDataSchema,
});
export const portalReleaseExpectedSchema = portalReleaseCoordinatesSchema.extend({ approvedRevision: portalReleaseRevisionSchema, actualInputRevision: portalReleaseRevisionSchema });
type PortalReleaseExpected = z.infer<typeof portalReleaseExpectedSchema>;

export function portalReleaseTemplatePaths({ custom, ...base }: PortalReleaseManifest['templates']): string[] {
  return [...Object.values(base), ...Object.values(custom ?? {})];
}

/** Validate the complete registry and closed projection before any payload reads. */
export function validatePortalReleaseEnvelopes(
  release: unknown,
  bindings: unknown,
  expected: PortalReleaseExpected,
): { manifest: PortalReleaseManifest; bindings: PortalDeploymentBindings } {
  const input = portalReleaseExpectedSchema.safeParse(expected);
  if (!input.success || input.data.approvedRevision !== input.data.actualInputRevision) {
    throw new Error('portal revision or expected coordinates are invalid');
  }
  const { installationId, orgInfraAccountId, homeRegion, approvedRevision } = input.data;
  const built = releaseSchema.safeParse(release);
  if (!built.success) {
    const field = built.error.issues[0]?.path[0];
    throw new Error(`invalid portal release ${field === 'templates' ? 'template registry' : field === 'artifacts' ? 'artifact registry' : field === 'revision' ? 'revision' : 'coordinates or schema'}`);
  }
  const bound = bindingsSchema.safeParse(bindings);
  if (!bound.success) throw new Error('invalid closed portal bindings or revision');
  for (const envelope of [built.data, bound.data]) {
    if (envelope.installationId !== installationId || envelope.orgInfraAccountId !== orgInfraAccountId ||
        envelope.homeRegion !== homeRegion || envelope.installationId.split(':')[1] === orgInfraAccountId) {
      throw new Error('portal release coordinate mismatch');
    }
    if (envelope.revision !== approvedRevision) throw new Error('portal release revision mismatch');
  }
  const { data } = bound.data;
  if (data.managementAccountId !== installationId.split(':')[1] || data.orgInfraAccountId !== orgInfraAccountId ||
      data.homeRegion !== homeRegion) throw new Error('portal binding data coordinate mismatch');
  const manifest: PortalReleaseManifest = built.data;
  const required = new Set([...portalReleaseTemplatePaths(manifest.templates), ...Object.values(PORTAL_ZIP_PATHS)]);
  for (const { path } of manifest.artifacts) {
    if (!required.delete(path)) throw new Error('unexpected or duplicate portal artifact path');
  }
  if (required.size) throw new Error('missing required portal artifacts');
  return { manifest, bindings: bound.data };
}

export function assertPortalArtifactDigest(path: string, sha256: string, bytes: Uint8Array): void {
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error(`portal artifact digest mismatch: ${path}`);
}

/** Package consistency only. Does not prove stack absence, ownership, durable closure, or execution provenance, or grant authority to publish. */
export function verifyPortalRelease(
  release: unknown,
  bindings: unknown,
  expected: PortalReleaseExpected,
  readBundleFile: (relativePath: string) => Uint8Array,
): PortalDeploymentBindings {
  const { manifest, bindings: closed } = validatePortalReleaseEnvelopes(release, bindings, expected);
  for (const { path, sha256 } of manifest.artifacts) {
    let bytes: Uint8Array;
    try { bytes = readBundleFile(path); } catch { throw new Error(`unreadable portal artifact: ${path}`); }
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength) throw new Error(`unreadable portal artifact: ${path}`);
    assertPortalArtifactDigest(path, sha256, bytes);
  }
  return closed;
}
