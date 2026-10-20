import { expect, test } from 'vitest';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { generatedFromInventory, type LiveContext } from '../lib/config/live-context.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { buildDeploymentManifest, persistDeploymentManifest, type DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';

function fixture(options: { repository?: string | false; enabled?: boolean; identity?: boolean } = {}) {
  const config = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: options.identity ?? false },
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false }, images: { ...example.foundation.images, enabled: false } },
    projects: [{ key: 'payments', repository: options.repository ?? 'payments', environments: { beta: { enabled: options.enabled ?? true,
      accountName: 'payments-beta', email: 'AWS+payments-beta@Example.com', deployRegions: ['eu-west-1'] } }, pipeline: { requireProductionApproval: false } }] });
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

test.each(['account-only', 'no-envs'])('manifest/composer selection creates no repo, read-role or pipeline targets for %s project', (mode) => {
  const f = fixture(mode === 'account-only' ? { repository: false } : { enabled: false });
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  expect(manifest.targets.some((t) => t.stackName === 'AppReposStack')).toBe(false);
  expect(manifest.targets.some((t) => t.stackName === 'OrgForgeProjectPipelinePayments')).toBe(false);
  expect(manifest.targets.some((t) => t.stackName === 'OrgForgeProjectPaymentsStack' && t.purpose === 'inventory')).toBe(true);
});

test('fresh disabled identity has no identity work or readiness targets; billing and all toolkit regions remain included', () => {
  const f = fixture();
  const manifest = buildDeploymentManifest({ ...f, previous: [] });
  expect(manifest.identityWork).toBe('none');
  expect(manifest.targets.filter((t) => t.purpose === 'identity-resources' || t.purpose === 'assignments')).toEqual([]);
  expect(manifest.targets.some((t) => t.stackName === 'OrgForgeBillingStack' && t.accountId === '111111111111')).toBe(true);
  expect(manifest.targets.filter((t) => t.stackName === 'CDKToolkit' && t.accountId === '666666666666').map((t) => t.region).sort())
    .toEqual(['eu-west-1', 'us-west-2']);
});

test('prior inactive targets get explicit lifecycle actions rather than disappearing from authority', () => {
  const f = fixture({ repository: false });
  const previous: DeploymentTarget[] = [
    { key: 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack', kind: 'management', accountId: '111111111111', region: 'us-west-2',
      stackName: 'OrgForgeAccessAssignmentsStack', action: 'deploy', purpose: 'assignments' },
    { key: 'member/222222222222/us-west-2/OrgForgeAccessStack', kind: 'member', accountId: '222222222222', region: 'us-west-2',
      stackName: 'OrgForgeAccessStack', action: 'deploy', purpose: 'identity-resources' },
    { key: 'member/222222222222/us-west-2/OrgForgeProjectPipelinePayments', kind: 'member', accountId: '222222222222', region: 'us-west-2',
      stackName: 'OrgForgeProjectPipelinePayments', action: 'deploy', purpose: 'pipeline', projectKey: 'payments' },
  ];
  const manifest = buildDeploymentManifest({ ...f, previous });
  expect(manifest.identityWork).toBe('cleanup');
  expect(manifest.targets.find((t) => t.stackName === 'OrgForgeAccessAssignmentsStack')?.action).toBe('delete');
  expect(manifest.targets.find((t) => t.stackName === 'OrgForgeAccessStack')?.action).toBe('preserve');
  expect(manifest.targets.find((t) => t.stackName === 'OrgForgeProjectPipelinePayments')?.action).toBe('deactivate');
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
