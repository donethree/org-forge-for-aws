import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { generatedFromInventory, type LiveContext } from '../lib/config/live-context.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { buildDeploymentManifest, persistDeploymentManifest, type DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { deploymentTargetSchema } from '../lib/pipeline/deployment-target.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';

function fixture(options: { enabled?: boolean; identity?: boolean } = {}) {
  const config = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: options.identity ?? false },
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false } },
    projects: [{ key: 'payments', templateVersion: '1.0', scps: [], environments: { beta: { enabled: options.enabled ?? true,
      accountName: 'payments-beta', email: 'AWS+payments-beta@Example.com', deployRegions: ['eu-west-1'] } } }] });
  const { manifest, snapshots } = inventorySnapshots();
  Object.assign(snapshots.OrgForgeBootstrapStack.outputs, { RootId: 'r-example', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' });
  snapshots.OrgForgeBootstrapStack.template.Resources.ApplicationsOU = { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Applications', ParentId: 'r-example' } };
  snapshots.OrgForgeBootstrapStack.template.Outputs = { ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } } };
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), accounts: parseInventoryManifest(manifest).accounts,
    stacks: snapshots, accountStates: { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE' } };
  const context: LiveContext = { version: 1, inventory, active: selectActiveAccounts(config, inventory),
    generated: generatedFromInventory({ config, inventory, identityCenter: { instanceArn: '', identityStoreId: '' } }) };
  return { config, context };
}

test.each([true, false])('project inventory and the org pipeline remain when environment enabled=%s', (enabled) => {
  const f = fixture({ enabled });
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  expect(manifest.targets.filter((t) => t.purpose === 'pipeline').map((t) => t.stackName)).toEqual(['OrganizationPipelineStack']);
  expect(manifest.targets.some((t) => t.stackName === 'OrgForgeProjectPaymentsStack' && t.purpose === 'inventory')).toBe(true);
});

test('fresh disabled identity has no identity work or readiness targets; billing and all toolkit regions remain included', () => {
  const f = fixture();
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  expect(manifest.identityWork).toBe('none');
  expect(manifest.targets.filter((t) => t.purpose === 'identity-resources' || t.purpose === 'assignments')).toEqual([]);
  expect(manifest.targets.some((t) => t.stackName === 'OrgForgeBillingStack' && t.accountId === '111111111111')).toBe(true);
  expect(manifest.targets.filter((t) => t.stackName === 'CDKToolkit').map((t) => `${t.accountId}/${t.region}`)).toEqual(['222222222222/us-west-2']);
});

test('the organization repository target stays deployable in org-infra across manifest builds', () => {
  const f = fixture();
  const organizationSource: DeploymentTarget = { key: 'member/222222222222/us-west-2/OrganizationSourceStack', kind: 'member', accountId: '222222222222',
    region: 'us-west-2', stackName: 'OrganizationSourceStack', purpose: 'source', action: 'deploy', updateOwner: 'foundation' };
  const organizationSources = (targets: DeploymentTarget[]) => targets.filter((t) => t.stackName === 'OrganizationSourceStack');
  const fresh = buildDeploymentManifest({ ...f, previous: [] });
  expect(organizationSources(fresh.targets)).toEqual([organizationSource]);
  const next = buildDeploymentManifest({ ...f, previous: fresh.targets });
  expect(organizationSources(next.targets)).toEqual([organizationSource]);
  const pipeline = { ...organizationSource, stackName: 'OrganizationPipelineStack', key: 'member/222222222222/us-west-2/OrganizationPipelineStack',
    purpose: 'pipeline', updateOwner: 'cdk-self-mutation' };
  for (const manifest of [fresh, next]) expect(manifest.targets.filter((t) => t.purpose === 'pipeline')).toEqual([pipeline]);
});

test('prior inactive targets get explicit lifecycle actions rather than disappearing from authority', () => {
  const f = fixture({ enabled: false });
  const previous: DeploymentTarget[] = [
    { key: 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack', kind: 'management', accountId: '111111111111', region: 'us-west-2',
      stackName: 'OrgForgeAccessAssignmentsStack', action: 'deploy', purpose: 'assignments', updateOwner: 'foundation' },
    { key: 'member/222222222222/us-west-2/OrgForgeAccessStack', kind: 'member', accountId: '222222222222', region: 'us-west-2',
      stackName: 'OrgForgeAccessStack', action: 'deploy', purpose: 'identity-resources', updateOwner: 'foundation' },
    { key: 'member/666666666666/us-west-2/MemberBaselineStack', kind: 'member', accountId: '666666666666', region: 'us-west-2',
      stackName: 'MemberBaselineStack', action: 'deploy', purpose: 'baseline', updateOwner: 'foundation', projectKey: 'payments' },
  ];
  const manifest = buildDeploymentManifest({ ...f, previous });
  expect(manifest.identityWork).toBe('cleanup');
  expect(manifest.targets.find((t) => t.stackName === 'OrgForgeAccessAssignmentsStack')?.action).toBe('delete');
  expect(manifest.targets.find((t) => t.stackName === 'OrgForgeAccessStack')?.action).toBe('preserve');
  expect(manifest.targets.find((t) => t.stackName === 'MemberBaselineStack')?.action).toBe('deactivate');
});

test('deployment target records are durable through the native root manifest/revision update, not a separate backend', async () => {
  const f = fixture();
  const deployment = buildDeploymentManifest({ ...f, previous: [] });
  const root = f.context.inventory.stacks.OrgForgeBootstrapStack;
  let submitted: any;
  await persistDeploymentManifest({ async read() { return root; }, async deploy(template) { submitted = template; } },
    { inventory: f.context.inventory, deployment, expectedFingerprint: templateFingerprint(root.template) });
  expect(submitted.Metadata.OrgForgeInventory.targets).toEqual(deployment.targets);
  expect(submitted.Resources.ApplicationsOU.Properties.Tags).toContainEqual({ Key: 'org-forge:inventory-revision', Value: expect.stringMatching(/^[a-f0-9]{64}$/) });
});

test('foreign-account or unsafe deletion records cannot become deployment authority', () => {
  const f = fixture();
  const previous = [{ key: 'management/999999999999/us-west-2/OrgForgeBootstrapStack', kind: 'management', accountId: '999999999999',
    region: 'us-west-2', stackName: 'OrgForgeBootstrapStack', action: 'delete', purpose: 'inventory' }] as DeploymentTarget[];
  expect(() => buildDeploymentManifest({ ...f, previous })).toThrow();
});

test.each([
  ['baseline', 'AppReposStack', '222222222222'],
  ['baseline', 'OfP000000000000-AuthorBridge', '666666666666'],
  ['baseline', 'OfP000000000000-Foundation', '222222222222'],
  ['baseline', 'OfP0123456789ab-Pipeline', '666666666666'],
  ['delivery-source', 'OrgForgeDelivery0123456789abSource', '333333333333'],
  ['delivery-target', 'OrgForgeDelivery0123456789abTarget', '666666666666'],
])('an inactive %s draft record cannot become native deployment authority', (purpose, stackName, accountId) => {
  expect(deploymentTargetSchema.safeParse({ key: `member/${accountId}/us-west-2/${stackName}`, kind: 'member',
    accountId, region: 'us-west-2', stackName, action: 'deploy', purpose, projectKey: 'payments', updateOwner: 'foundation' }).success).toBe(false);
});
