import { createHash } from 'node:crypto';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { loadInventory } from '../../lib/inventory/read-inventory.js';
import { manifestTemplate } from '../../lib/inventory/manifest.js';
import type { CfnTemplate, InventoryManifest, InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import type { DeploymentTarget } from '../../lib/pipeline/deployment-manifest.js';
import { OrgForgeBillingStack } from '../../lib/management/org-forge-billing-stack.js';
import { OrgForgePoliciesStack } from '../../lib/management/org-forge-policies-stack.js';
import { nativeContext } from './native-context.js';
import { verifyDeployment } from '../../lib/pipeline/readiness.js';
import type { DeploymentManifest } from '../../lib/pipeline/deployment-manifest.js';
import { desiredMemberTargets } from '../../lib/pipeline/deployment-manifest.js';
import { synthesizeMemberTemplates } from '../../lib/pipeline/member-composition.js';

export function nativePhase2Fixture(identity = false, controlPlaneInstalled = true) {
  const f = nativeContext(identity); const installation = f.context.inventory.manifest.installation;
  const native = new Map<string, OwnedStackSnapshot>(Object.values(f.context.inventory.stacks).map((s) => [`management/111111111111/us-west-2/${s.stackName}`, structuredClone(s)]));
  const rootKey = 'management/111111111111/us-west-2/OrgForgeBootstrapStack';
  const writes: string[] = []; const persisted: unknown[] = [];
  const states: Record<string, string> = { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE' };
  const root = () => native.get(rootKey)!;
  const readTarget = async (t: DeploymentTarget) => structuredClone(native.get(t.key) ?? null);
  let accountNumber = 777777777777;
  const installNative = (t: DeploymentTarget, template: CfnTemplate) => {
    const old = native.get(t.key); const physicalIds = { ...old?.physicalIds };
    for (const [id, resource] of Object.entries(template.Resources)) if (!physicalIds[id]) {
      const hash = createHash('sha256').update(`${t.key}/${id}`).digest('hex');
      const name = ['RoleName', 'BucketName', 'RepositoryName', 'Name'].map((key) => resource.Properties?.[key]).find((value) => typeof value === 'string');
      physicalIds[id] = resource.Type === 'AWS::Organizations::Account' ? String(accountNumber++)
        : resource.Type === 'AWS::SSO::PermissionSet' ? `arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-${hash.slice(0, 16)}`
          : resource.Type === 'AWS::IdentityStore::Group' ? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}` : typeof name === 'string' ? name : `${id}-physical`;
    }
    const resolve = (value: any): string => {
      if (typeof value === 'string') return value;
      if (value?.['Fn::GetAtt']) return physicalIds[value['Fn::GetAtt'][0]] ?? 'physical-value';
      if (value?.Ref) return physicalIds[value.Ref] ?? 'physical-ref';
      return JSON.stringify(value);
    };
    native.set(t.key, { stackName: t.stackName, stackId: `arn:aws:cloudformation:${t.region}:${t.accountId}:stack/${t.stackName}/native`,
      status: 'UPDATE_COMPLETE', template: structuredClone(template), physicalIds,
      outputs: Object.fromEntries(Object.entries(template.Outputs ?? {}).map(([key, output]: [string, any]) => [key, resolve(output.Value)])),
      tags: { 'org-forge:installation': installation.installationId } });
  };
  const deploy = async (t: DeploymentTarget, template: CfnTemplate) => { writes.push(`deploy:${t.stackName}`); installNative(t, template); };
  // Phase 2 runs inside the already bootstrapped organization pipeline, not
  // from an account-only cloud missing the very pipeline that invokes it.
  const controlTargets = controlPlaneInstalled ? desiredMemberTargets({ config: f.config, generated: f.context.generated })
    .filter((t) => ['OrganizationSourceStack', 'OrganizationPipelineStack'].includes(t.stackName)) : [];
  const controlTemplates = synthesizeMemberTemplates({ config: f.config, context: f.context,
    manifest: { installationId: installation.installationId, identityWork: 'none', targets: controlTargets } });
  for (const t of controlTargets) installNative(t, controlTemplates[t.key]);
  root().template = manifestTemplate(root().template, { ...f.context.inventory.manifest, targets: controlTargets,
    targetStates: Object.fromEntries(controlTargets.map((t) => [t.key, { state: 'owned' as const }])) });
  const loadNative = async (): Promise<InventorySnapshot> => {
    const reader = { async readStack(name: string) { return structuredClone(native.get(`management/111111111111/us-west-2/${name}`) ?? null); },
      async listOwnedStackNames() { return [...native.entries()].filter(([key]) => key.startsWith('management/')).map(([, value]) => value.stackName); } };
    const inventory = (await loadInventory(reader, installation, 'steady'))!;
    return { ...inventory, accountStates: Object.fromEntries(Object.values(inventory.accounts).filter((a) => a.accountId)
      .map((a) => [a.accountId!, states[a.accountId!] ?? 'ACTIVE'])) };
  };
  const deps = {
    loadInventory: loadNative,
    async persistInventory(next: InventoryManifest) { writes.push('checkpoint'); root().template = manifestTemplate(root().template, next); },
    async deployInventoryStack(input: { stackName: string; templateBody: string }) {
      await deploy({ key: `management/111111111111/us-west-2/${input.stackName}`, kind: 'management', accountId: '111111111111',
        region: 'us-west-2', stackName: input.stackName, purpose: 'inventory', action: 'deploy', updateOwner: 'foundation' }, JSON.parse(input.templateBody));
    },
    async preflight() { return { ok: true, failures: [] as string[], warnings: [] as string[] }; },
    async discover() { return { organizationId: installation.organizationId, rootId: 'r-example',
      instances: identity ? [{ instanceArn: f.context.generated.identityCenter.instanceArn, identityStoreId: f.context.generated.identityCenter.identityStoreId }] : [] }; },
    async persist(context: unknown) { persisted.push(structuredClone(context)); },
    deployment: {
      readTarget, deployTarget: deploy,
      async deleteTarget(t: DeploymentTarget) { writes.push(`delete:${t.stackName}`); native.delete(t.key); },
      async waitDeleted(t: DeploymentTarget) { writes.push(`wait:${t.stackName}`); },
      async bootstrapTarget(t: DeploymentTarget, template: CfnTemplate) {
        if (JSON.stringify(native.get(t.key)?.template) !== JSON.stringify(template)) await deploy(t, template);
      },
      async runningExecutions() { return [] as string[]; },
    },
    async verifyOrg(manifest: DeploymentManifest) { writes.push('verify'); return verifyDeployment({ readStack: readTarget,
      async inspectControlPlane(input) { return input.targets.filter((t) => t.kind === 'member' && t.action !== 'delete').map((t) => ({ key: t.key, ok: true, detail: 'read-only SDK boundary fixture' })); } }, manifest); },
  };
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const billing = new OrgForgeBillingStack(app, 'OrgForgeBillingStack', { alertEmails: f.config.billing.alertEmails, thresholdsUsd: f.config.billing.monthlyThresholdsUsd });
  const policies = new OrgForgePoliciesStack(app, 'OrgForgePoliciesStack', { rootId: 'r-example', baselineStrategy: 'create' });
  const extraManagementStacks = [billing, policies].map((s) => ({ stackName: s.stackName, templateBody: JSON.stringify(Template.fromStack(s).toJSON()) }));
  return { ...f, deps, native, writes, states, persisted, loadNative, extraManagementStacks, root };
}
