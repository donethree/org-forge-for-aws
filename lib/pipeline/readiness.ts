import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import type { OwnedStackSnapshot } from '../inventory/types.js';
import { verifyManifestStacks } from './verify.js';
import { deploymentTargetSchema } from './deployment-target.js';
import { INSPECTED_RESOURCE_TYPES, verifyNativeContracts } from './readiness-template.js';
import { MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK, DELEGATED_ACCESS_STACK, MEMBER_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';

export interface ReadinessResult {
  ok: boolean; layer: 'deployed-structure';
  checks: { targetKey: string; status: 'passed' | 'failed' | 'not-applicable'; detail: string }[];
  unverified: string[];
}
export interface ReadinessDeps {
  readStack(target: DeploymentTarget): Promise<OwnedStackSnapshot | null>;
  inspectControlPlane(manifest: DeploymentManifest): Promise<{ key: string; ok: boolean; detail: string }[]>;
}
export async function verifyDeployment(deps: ReadinessDeps, manifest: DeploymentManifest): Promise<ReadinessResult> {
  const checks: ReadinessResult['checks'] = []; const snapshots = new Map<string, OwnedStackSnapshot>(); const keys = new Set<string>();
  const fail = (targetKey: string, detail: string) => checks.push({ targetKey, status: 'failed', detail });
  if (!manifest.targets.length) fail('manifest', 'empty deployment manifest cannot prove organization structure');
  for (const target of manifest.targets) {
    try {
      deploymentTargetSchema.parse(target);
      if (keys.has(target.key)) throw new Error('duplicate target coordinates'); keys.add(target.key);
      const native = await deps.readStack(target); if (native) snapshots.set(target.key, native);
      const presence = await verifyManifestStacks({ async readTarget() { return native; } }, { ...manifest, targets: [target] });
      if (!presence.ok) throw new Error(presence.failures.join('; '));
      checks.push({ targetKey: target.key, status: 'passed', detail: target.action === 'delete' ? 'assignment deletion verified absent' : 'native ownership/status verified in target account/region' });
    } catch (error) { fail(target.key, error instanceof Error ? error.message : String(error)); }
  }
  if (manifest.identityWork === 'manage') for (const [name, kind] of [[MGMT_OWNERSHIP_STACK, 'management'], [MGMT_ASSIGNMENTS_STACK, 'management'], [DELEGATED_ACCESS_STACK, 'member'], [MEMBER_ASSIGNMENTS_STACK, 'member']]) {
    if (!manifest.targets.some((t) => t.stackName === name && t.kind === kind && t.action === 'deploy')) fail('manifest/identity', `enabled identity manifest is missing ${name}`);
  }
  for (const target of manifest.targets) {
    const native = snapshots.get(target.key); if (!native || target.action === 'delete') continue;
    try { verifyNativeContracts(target, native, manifest, snapshots); }
    catch (error) { fail(target.key, error instanceof Error ? error.message : String(error)); }
  }
  if (!checks.some((c) => c.status === 'failed')) {
    try {
      const inspected = await deps.inspectControlPlane(manifest);
      for (const target of manifest.targets.filter((t) => t.kind === 'member' && t.action !== 'delete')) {
        const native = snapshots.get(target.key)!;
        const needed = Object.values(native.template.Resources).some((r) => INSPECTED_RESOURCE_TYPES.has(r.Type));
        const results = inspected.filter((r) => r.key === target.key);
        if (needed && results.length !== 1) fail(target.key, 'required read-only service inspection is missing or duplicated');
      }
      for (const result of inspected) checks.push({ targetKey: result.key, status: result.ok ? 'passed' : 'failed', detail: result.detail });
    } catch (error) { fail('service-inspection', error instanceof Error ? error.message : String(error)); }
  }
  return { ok: !checks.some((c) => c.status === 'failed'), layer: 'deployed-structure', checks, unverified: [
    'Real source-event delivery requires a separately authorized acceptance test.',
    'Organization pipeline self-mutation and KMS-encrypted artifact consumption require a separately authorized acceptance test.',
    'Project pipeline initialization is not yet integrated; project delivery is unverified.',
    'Actual project deployment requires a separately authorized acceptance test.',
    'Runtime ECR push/pull authorization requires a separately authorized acceptance test.',
  ] };
}
