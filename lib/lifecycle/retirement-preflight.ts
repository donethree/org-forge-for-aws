import type { InventoryManifest, InventorySnapshot, OwnedStackSnapshot } from '../inventory/types.js';
import type { DeploymentTarget } from '../pipeline/deployment-target.js';
import { validateDeploymentOwnership } from '../pipeline/deployment-ownership.js';
import { reconcileTargets } from '../pipeline/reconcile-targets.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { verifyRetirementBridgeSourceTrust, type BridgeCutoverDeps } from '../project-access/bridge-cutover.js';

export async function retirementEvidence(inventory: InventorySnapshot, accountId: string,
  read: (target: DeploymentTarget) => Promise<OwnedStackSnapshot | null>,
  readRole?: BridgeCutoverDeps['readRole'],
): Promise<NonNullable<InventoryManifest['retirements']>[string]['targets']> {
  const manifest = inventory.manifest; const evidence: NonNullable<InventoryManifest['retirements']>[string]['targets'] = {};
  const validate = (target: DeploymentTarget, native: OwnedStackSnapshot | null) => {
    if (!native) throw new Error(`missing retirement target: ${target.key}`);
    validateDeploymentOwnership({ StackName: native.stackName, StackId: native.stackId,
      Tags: Object.entries(native.tags).map(([Key, Value]) => ({ Key, Value })) }, target.stackName,
    { installationId: manifest.installation.installationId, accountId: target.accountId, region: target.region, expectedStackId: native.stackId });
    if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(native.status)) throw new Error(`unhealthy retirement target: ${target.key}`);
    return native;
  };
  const assignmentsGone = (native: OwnedStackSnapshot) => {
    if (Object.values(native.template.Resources).some((r) => r.Type === 'AWS::SSO::Assignment' &&
        (typeof r.Properties?.TargetId !== 'string' || !/^\d{12}$/.test(r.Properties.TargetId) || r.Properties.TargetId === accountId))) {
      throw new Error(`assignment cleanup required before retirement: ${native.stackName}`);
    }
  };
  for (const native of Object.values(inventory.stacks)) assignmentsGone(native);
  for (const target of manifest.targets ?? []) {
    if (target.accountId === accountId) {
      const state = manifest.targetStates?.[target.key];
      if (target.kind !== 'member' || !['baseline', 'author-bridge'].includes(target.purpose) || target.action !== 'deactivate' ||
          state?.state !== 'owned' || state.template || state.previousFingerprint) throw new Error(`completed platform deactivation required before retirement: ${target.key}`);
      const native = validate(target, await read(target));
      const dormant = reconcileTargets({ manifest: { installationId: manifest.installation.installationId, targets: [target], identityWork: 'none' },
        previousTemplates: { [target.key]: native.template }, freshTemplates: {} })[0].template!;
      if (templateFingerprint(dormant) !== templateFingerprint(native.template)) throw new Error(`platform target is not deactivated: ${target.key}`);
      if (target.purpose === 'author-bridge') await verifyRetirementBridgeSourceTrust(inventory, target, { readStack: read, readRole });
      evidence[target.key] = { stackId: native.stackId, templateFingerprint: templateFingerprint(native.template) };
    } else if (target.purpose === 'assignments') {
      const state = manifest.targetStates?.[target.key];
      if (state?.state !== 'owned' || state.template || state.previousFingerprint || target.action === 'delete') throw new Error(`assignment cleanup unfinished: ${target.key}`);
      assignmentsGone(validate(target, await read(target)));
    }
  }
  return evidence;
}
