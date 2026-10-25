import example from '../../config/organization.config.example.js';
import { validateOrganizationConfig } from '../../lib/config/schema.js';
import { generatedFromInventory, type LiveContext } from '../../lib/config/live-context.js';
import { selectActiveAccounts } from '../../lib/inventory/reconcile.js';
import { parseInventoryManifest, type InventorySnapshot } from '../../lib/inventory/types.js';
import { inventorySnapshots } from './inventory.js';

export function nativeContext(identity = false, repository: string | false = 'payments') {
  const config = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: identity },
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false }, images: { ...example.foundation.images, enabled: false } },
    projects: [{ key: 'payments', repository, environments: { beta: { enabled: true, accountName: 'payments-beta',
      email: 'AWS+payments-beta@Example.com', deployRegions: ['eu-west-1'] } }, pipeline: { requireProductionApproval: false } }] });
  const { manifest, snapshots } = inventorySnapshots();
  Object.assign(snapshots.OrgForgeBootstrapStack.outputs, { RootId: 'r-example', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' });
  snapshots.OrgForgeBootstrapStack.template.Resources.ApplicationsOU = { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Applications', ParentId: 'r-example' } };
  snapshots.OrgForgeBootstrapStack.template.Outputs = { ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } } };
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), accounts: parseInventoryManifest(manifest).accounts,
    stacks: snapshots, accountStates: { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE' } };
  const identityCenter = { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456', identityStoreId: 'd-1234567890',
    permissionSetArns: { OrganizationAdmin: 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456' } };
  const context: LiveContext = { version: 1, inventory, active: selectActiveAccounts(config, inventory), generated: generatedFromInventory({ config, inventory, identityCenter }) };
  return { config, context };
}
