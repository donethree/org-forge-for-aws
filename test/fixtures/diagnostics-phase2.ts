import { createHash } from 'node:crypto';
import { nativeContext } from './native-context.js';
import { pipelineFixture } from './diagnostics.js';
import { desiredMemberTargets, type DeploymentTarget } from '../../lib/pipeline/deployment-manifest.js';
import { loadInventory } from '../../lib/inventory/read-inventory.js';
import { manifestTemplate } from '../../lib/inventory/manifest.js';
import type { CfnTemplate, InventoryManifest, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import type { Phase2Deps } from '../../lib/pipeline/phase2.js';

/** Hand-written native snapshots, NOT CDK output. Exercises checkpoint orchestration only. */
export function diagnosticsPhase2Fixture() {
  const f = nativeContext(true, false); const installation = f.context.inventory.manifest.installation;
  const key = (name: string) => `management/111111111111/us-west-2/${name}`;
  const native = new Map<string, OwnedStackSnapshot>(Object.values(f.context.inventory.stacks).map((s) => [key(s.stackName), structuredClone(s)]));
  const root = () => native.get(key('OrgForgeBootstrapStack'))!;
  const writes: string[] = [];
  const install = (t: DeploymentTarget, template: CfnTemplate) => {
    const physicalIds = { ...native.get(t.key)?.physicalIds };
    for (const [id, resource] of Object.entries(template.Resources)) physicalIds[id] ??= resource.Type === 'AWS::SSO::PermissionSet'
      ? `arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-${createHash('sha256').update(id).digest('hex').slice(0, 16)}` : `${id}-physical`;
    const value = (v: any): string => typeof v === 'string' ? v : physicalIds[v?.['Fn::GetAtt']?.[0] ?? v?.Ref] ?? 'fixture';
    native.set(t.key, { stackName: t.stackName, stackId: `arn:aws:cloudformation:${t.region}:${t.accountId}:stack/${t.stackName}/fixture`,
      status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': installation.installationId }, physicalIds,
      template: structuredClone(template), outputs: Object.fromEntries(Object.entries(template.Outputs ?? {}).map(([k, v]: [string, any]) => [k, value(v.Value)])) });
  };
  const control = desiredMemberTargets({ config: f.config, generated: f.context.generated }).filter((t) => ['OrganizationSourceStack', 'OrganizationPipelineStack'].includes(t.stackName));
  for (const t of control) {
    if (t.stackName === 'OrganizationPipelineStack') native.set(t.key, pipelineFixture());
    else install(t, { Resources: { Repository: { Type: 'AWS::CodeCommit::Repository' } } });
  }
  root().template = manifestTemplate(root().template, { ...f.context.inventory.manifest, targets: control,
    targetStates: Object.fromEntries(control.map((t) => [t.key, { state: 'owned' as const }])) });
  const readTarget = async (t: DeploymentTarget) => structuredClone(native.get(t.key) ?? null);
  const deps: Phase2Deps = {
    async loadInventory() {
      const inventory = (await loadInventory({ async readStack(name) { return structuredClone(native.get(key(name)) ?? null); },
        async listOwnedStackNames() { return [...native].filter(([k]) => k.startsWith('management/')).map(([, s]) => s.stackName); } }, installation, 'steady'))!;
      return { ...inventory, accountStates: f.context.inventory.accountStates };
    },
    async persistInventory(next: InventoryManifest) { writes.push('checkpoint'); root().template = manifestTemplate(root().template, next); },
    async deployInventoryStack(input) {
      writes.push(`deploy:${input.stackName}`);
      install({ key: key(input.stackName), accountId: '111111111111', region: 'us-west-2', stackName: input.stackName,
        action: 'deploy', kind: 'management', purpose: 'inventory', updateOwner: 'foundation' }, JSON.parse(input.templateBody));
    },
    async preflight() { return { ok: true, failures: [], warnings: [] }; },
    async discover() { return { organizationId: installation.organizationId, rootId: 'r-example',
      instances: [{ instanceArn: f.context.generated.identityCenter.instanceArn, identityStoreId: 'd-1234567890' }] }; },
    async readProjectAccessOwners() { return { groups: [], sets: [] }; },
    async persist() {},
    deployment: { readTarget, async deployTarget(t, template) { writes.push(`deploy:${t.stackName}`); install(t, template); },
      async bootstrapTarget(t, template) { if (!native.has(t.key)) { writes.push(`deploy:${t.stackName}`); install(t, template); } },
      async deleteTarget(t) { writes.push(`delete:${t.stackName}`); native.delete(t.key); },
      async waitDeleted(t) { writes.push(`wait:${t.stackName}`); }, async runningExecutions() { return []; } },
    async verifyOrg() { writes.push('verify'); return { ok: true, layer: 'deployed-structure', checks: [], unverified: ['effective SSO access'] }; },
  };
  const extraManagementStacks = [{ stackName: 'OrgForgeBillingStack', templateBody: JSON.stringify({ Resources: { Budget: { Type: 'AWS::Budgets::Budget' } } }) },
    { stackName: 'OrgForgePoliciesStack', templateBody: JSON.stringify({ Resources: { Policy: { Type: 'AWS::Organizations::Policy' } } }) }];
  return { ...f, deps, native, writes, extraManagementStacks };
}
