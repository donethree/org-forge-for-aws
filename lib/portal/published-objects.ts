import { z } from 'zod';
import { organizationArtifactBucketName } from '../config/names.js';
import { portalDeployArtifactSizeLimit, type VerifiedPortalDeployInput } from './deploy-input.js';
import { PublicationDenied, putPortalObjectOnce, requirePortalBucketVersioning,
  type PortalPublicationSender as Sender, type PortalPublishedObjectReceipt } from './publication-transport.js';
import { PORTAL_BASE_TEMPLATES, PORTAL_CUSTOM_TEMPLATES, PORTAL_ZIP_PATHS, portalReleaseCoordinatesSchema, portalReleaseRevisionSchema } from './release.js';

const approval = portalReleaseCoordinatesSchema.extend({
  installationId: portalReleaseCoordinatesSchema.shape.installationId.max(128),
  homeRegion: portalReleaseCoordinatesSchema.shape.homeRegion.max(32),
  organizationName: z.string().min(2).max(41).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
  approvedRevision: portalReleaseRevisionSchema,
  pipelineExecutionId: z.string().length(36).regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  customTemplates: z.boolean(),
  bucket: z.string().max(63), key: z.string().max(256),
  input: z.custom<VerifiedPortalDeployInput>(), sender: z.custom<Sender>(),
});

/** Only privileged orchestration may supply this independently validated approval. It must join the exact retained
 * snapshot and approved selection to the current execution/revision, installation, named bucket/key, and sender.
 * Pin the sender's effective endpoint, principal and home Region independently. Use a private transport and
 * wrappers that preserve command middleware/options and never log payloads or native diagnostics. The adapter
 * suppresses the pinned SDK command logger, not logging outside the command stack. */
export type PortalPublishedObjectAuthorization = Readonly<z.infer<typeof approval>>;

export type { PortalPublishedObjectReceipt } from './publication-transport.js';

const baseTemplates = new Set<string>(Object.values(PORTAL_BASE_TEMPLATES));
const customTemplates = new Set<string>(Object.values(PORTAL_CUSTOM_TEMPLATES));
const zips = new Set<string>(Object.values(PORTAL_ZIP_PATHS));

function prepare(input: VerifiedPortalDeployInput, path: unknown, sender: Sender, authorized: unknown) {
  try {
    const a = approval.parse(authorized);
    if (a.input !== input || a.sender !== sender || typeof sender.send !== 'function' ||
        a.installationId.split(':')[1] === a.orgInfraAccountId || typeof path !== 'string') throw new Error();
    const bindings = path === 'bindings.json';
    const zip = zips.has(path);
    if (!bindings && !zip && !baseTemplates.has(path) && !(a.customTemplates && customTemplates.has(path))) throw new Error();
    const bucket = organizationArtifactBucketName(a.organizationName);
    const key = `org-forge/portal/published/v1/${a.installationId}/${a.pipelineExecutionId}/${a.approvedRevision}/${bindings ? 'private/bindings.json' : path}`;
    if (a.bucket !== bucket || a.key !== key) throw new Error();

    const verified = input.copyBindings(); // Coordinates only. Never serialize this projection to publish it.
    if (verified.installationId !== a.installationId || verified.orgInfraAccountId !== a.orgInfraAccountId ||
        verified.homeRegion !== a.homeRegion || verified.revision !== a.approvedRevision) throw new Error();

    const selected = bindings ? input.copyBindingsFile() : input.copyBuildFile(path);
    const limit = portalDeployArtifactSizeLimit(bindings ? 'bindings' : 'build', path, a.customTemplates);
    if (limit === undefined || !(selected instanceof Uint8Array) || !selected.byteLength || selected.byteLength > limit) throw new Error();
    return { owner: { Bucket: bucket, ExpectedBucketOwner: a.orgInfraAccountId }, key,
      body: Buffer.from(selected), type: zip ? 'application/zip' : 'application/json' };
  } catch {
    throw new PublicationDenied('invalid-request');
  }
}

/** Native storage only: does not confer authority, select a deployment phase, or guarantee retention. The caller
 * must enforce same-account access, privacy, and isolation from competing writers/delete markers on this prefix.
 * Any failure aborts the publication; never reinvoke on an uncertain outcome or adopt an existing object. */
export async function publishPortalObject(
  input: VerifiedPortalDeployInput, path: unknown, sender: Sender, authorized: unknown,
): Promise<PortalPublishedObjectReceipt> {
  const { owner, key, body, type } = prepare(input, path, sender, authorized);
  await requirePortalBucketVersioning(sender, owner);
  return putPortalObjectOnce(sender, owner, key, body, type);
}
