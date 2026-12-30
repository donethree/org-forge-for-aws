import { RegionInfo } from 'aws-cdk-lib/region-info';
import { z } from 'zod';
import { cloudFormationChangeSetName, cloudFormationStackPartition } from '../cloudtrail/ownership.js';
import { portalReleaseCoordinatesSchema, portalReleaseRevisionSchema } from './release.js';
import { PORTAL_STACK_TARGETS } from './stack-ownership.js';

export const checkpointInstallation = portalReleaseCoordinatesSchema.extend({
  installationId: portalReleaseCoordinatesSchema.shape.installationId.max(128),
  homeRegion: portalReleaseCoordinatesSchema.shape.homeRegion.max(32),
  managementAccountId: z.string().regex(/^\d{12}$/),
  organizationName: z.string().min(2).max(41).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
}).refine(({ installationId, managementAccountId, orgInfraAccountId, homeRegion }) =>
  installationId.split(':')[1] === managementAccountId && managementAccountId !== orgInfraAccountId &&
  RegionInfo.get(homeRegion).partition === 'aws');

export const checkpointTarget = checkpointInstallation.safeExtend({ bucket: z.string().max(63), key: z.string().max(256) });
export type PortalCheckpointTarget = Readonly<z.infer<typeof checkpointTarget>>;
export const checkpointReceipt = z.strictObject({
  // S3 version IDs are opaque and may include URL-significant characters.
  versionId: z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/).refine((id) => id !== 'null'),
  // A single strong ETag, never '*' or a comma-separated conditional expression.
  eTag: z.string().min(3).max(256).regex(/^"[\x21\x23-\x2b\x2d-\x7e]+"$/),
});
export type PortalCheckpointReceipt = Readonly<z.infer<typeof checkpointReceipt>>;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const token = z.string().max(128).regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/);
const intentSchema = z.strictObject({
  approvedRevision: portalReleaseRevisionSchema,
  templateSha256: sha256,
  requestSha256: sha256,
  changeSetName: z.string().max(128).regex(/^[A-Za-z][A-Za-z0-9-]*$/),
  createClientToken: token,
  executeClientRequestToken: token,
});
const stackSlot = z.enum(['regional', 'edge', 'zone', 'certificate', 'managementReaders']);
type Slot = z.infer<typeof stackSlot>;
const nativeId = z.string().min(1).max(512).regex(/^[\x21-\x7e]+$/);
const nativeIds = { stackId: nativeId, changeSetId: nativeId };
export const createTransition = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('begin-create'), slot: stackSlot, intent: intentSchema }),
  z.strictObject({ kind: z.literal('record-create'), slot: stackSlot, ...nativeIds }),
  z.strictObject({ kind: z.literal('promote-create'), slot: stackSlot, ...nativeIds }),
]);

type Intent = Readonly<z.infer<typeof intentSchema>>;
type NativeIds = Readonly<{ stackId: string; changeSetId: string }>;
type CreateTransition = Readonly<z.infer<typeof createTransition>>;
export type PortalCheckpointPin = Readonly<{ state: 'unrecorded' } | { state: 'pending'; intent: Intent; stackId?: never; changeSetId?: never } |
  ({ state: 'pending' | 'owned'; intent: Intent } & NativeIds)>;
export type PortalCheckpointPins = Readonly<Record<Slot, PortalCheckpointPin>>;

const genesis = z.strictObject({ kind: z.literal('first-install'), evidenceId: sha256 });
export const firstInstallProof = checkpointTarget.safeExtend(genesis.shape);
export const checkpointEvent = z.discriminatedUnion('kind', [genesis, createTransition]);
export const checkpointEntry = z.strictObject({
  version: z.literal(1), target: checkpointTarget, previous: checkpointReceipt.nullable(), event: checkpointEvent,
});
export type CheckpointEntry = z.infer<typeof checkpointEntry>;

// One genesis and at most three distinct append-only transitions per fixed slot.
export const maxCheckpointVersions = 1 + 3 * stackSlot.options.length;

export function sameTarget(a: PortalCheckpointTarget, b: PortalCheckpointTarget): boolean {
  return a.installationId === b.installationId && a.managementAccountId === b.managementAccountId &&
    a.orgInfraAccountId === b.orgInfraAccountId && a.homeRegion === b.homeRegion && a.organizationName === b.organizationName &&
    a.bucket === b.bucket && a.key === b.key;
}

export function unrecordedPins(): PortalCheckpointPins {
  const slot = Object.freeze({ state: 'unrecorded' } as const);
  return Object.freeze({ regional: slot, edge: slot, zone: slot, certificate: slot, managementReaders: slot });
}

/** Used both before write and when replaying a journal; no "set snapshot" path. */
export function nextPin(target: PortalCheckpointTarget, prior: PortalCheckpointPin, transition: CreateTransition): PortalCheckpointPin | undefined {
  if (transition.kind === 'begin-create') {
    return prior.state === 'unrecorded' ? Object.freeze({ state: 'pending', intent: Object.freeze(transition.intent) }) : undefined;
  }
  if (prior.state !== 'pending') return;

  const { stackName, route } = PORTAL_STACK_TARGETS[transition.slot];
  const scope = {
    accountId: route === 'managementHome' ? target.managementAccountId : target.orgInfraAccountId,
    region: route === 'orgInfraEdge' ? 'us-east-1' : target.homeRegion,
    partition: 'aws', stackName,
  };
  const { stackId, changeSetId } = transition;
  if (cloudFormationStackPartition(stackId, scope) !== scope.partition ||
      cloudFormationChangeSetName(changeSetId, scope) !== prior.intent.changeSetName) return;

  if (transition.kind === 'record-create' && prior.stackId === undefined) {
    return Object.freeze({ state: 'pending', intent: prior.intent, stackId, changeSetId });
  }
  if (transition.kind === 'promote-create' && prior.stackId === stackId && prior.changeSetId === changeSetId) {
    return Object.freeze({ state: 'owned', intent: prior.intent, stackId, changeSetId });
  }
}
