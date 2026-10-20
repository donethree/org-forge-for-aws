import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { OrgForgeAccessResourcesStack } from '../lib/access/access-stack.js';
import { composeDelegatedAccess } from '../lib/access/composition.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { inventorySnapshots } from './fixtures/inventory.js';

test('real ownership synthesis through serialized native projection never duplicates OrganizationAdmin in delegated composition', () => {
  const config = validateOrganizationConfig({ ...example, projects: [], foundation: { ...example.foundation,
    dns: { ...example.foundation.dns, enabled: false }, images: { ...example.foundation.images, enabled: false } } });
  const { manifest, snapshots } = inventorySnapshots();
  Object.assign(snapshots.OrgForgeBootstrapStack.outputs, { RootId: 'r-example', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' });
  const owner = new OrgForgeAccessResourcesStack(new App(), 'OrgForgeAccessOwnershipStack', {
    instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456', identityStoreId: 'd-1234567890',
    permissionSets: { OrganizationAdmin: config.identity.permissionSets.OrganizationAdmin } });
  const ownerTemplate = Template.fromStack(owner).toJSON();
  const outputs = Object.fromEntries(Object.keys(ownerTemplate.Outputs).map((key) => [key, 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456']));
  snapshots.OrgForgeAccessOwnershipStack = { ...snapshots.OrgForgeProjectPaymentsStack, stackName: 'OrgForgeAccessOwnershipStack',
    template: { ...ownerTemplate, Resources: ownerTemplate.Resources }, outputs, physicalIds: {} };
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), stacks: snapshots, accounts: parseInventoryManifest(manifest).accounts,
    accountStates: { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE' } };
  const generated = JSON.parse(JSON.stringify(generatedFromInventory({ config, inventory,
    identityCenter: { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456', identityStoreId: 'd-1234567890' } })));
  expect(generated.identityCenter.permissionSetArns.OrganizationAdmin).toBe('arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456');
  const composed = composeDelegatedAccess(new App(), { config, generated });
  const delegated = Template.fromStack(composed!.resources);
  const assignments = Template.fromStack(composed!.assignments);
  expect(Object.values(delegated.findResources('AWS::SSO::PermissionSet')).filter((r: any) => r.Properties.Name === 'OrganizationAdmin')).toHaveLength(0);
  assignments.resourceCountIs('AWS::SSO::PermissionSet', 0);
  expect(Object.values(ownerTemplate.Resources).filter((r: any) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties.Name === 'OrganizationAdmin')).toHaveLength(1);
  delete generated.identityCenter.permissionSetArns.OrganizationAdmin;
  expect(() => composeDelegatedAccess(new App(), { config, generated })).toThrow(/OrganizationAdmin/);
});
