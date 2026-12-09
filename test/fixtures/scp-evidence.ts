import { validateOrganizationConfig } from '../../lib/config/schema.js';
import { projectStackName } from '../../lib/config/names.js';
import type { ScpHierarchy } from '../../lib/policies/evidence.js';
import { installationIdentity, ROOT_INVENTORY_STACK, type InventorySnapshot } from '../../lib/inventory/types.js';
import example from '../../config/organization.config.example.js';

export const root = 'r-demo';
export const applications = 'ou-demo-applications';
export const payments = 'ou-demo-payments1';
export const manual = 'ou-demo-manual01';
export const source = '222222222222';
export const beta = '333333333333';
export const retained = '444444444444';
export const imported = '555555555555';

export function scpFixture() {
  const installation = installationIdentity({ managementAccountId: '111111111111', organizationId: 'o-demoorg000',
    organizationName: example.organizationName, homeRegion: example.homeRegion });
  const stack = (name: string, logicalId: string, ouName: string, id: string, parentId: string) => ({
    stackName: name, stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/native`, status: 'CREATE_COMPLETE',
    tags: { 'org-forge:installation': installation.installationId }, physicalIds: { [logicalId]: id }, outputs: {},
    template: { Resources: { [logicalId]: { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: ouName, ParentId: parentId } } } },
  });
  const rootStack = stack(ROOT_INVENTORY_STACK, 'Apps', 'Applications', applications, root);
  Object.assign(rootStack, { outputs: { RootId: root, ApplicationsOuId: applications },
    template: { ...rootStack.template, Outputs: { ApplicationsOuId: { Value: { Ref: 'Apps' } } } } });
  const inventory: InventorySnapshot = { manifest: { version: 1, installation, accounts: {}, stacks: {
    [projectStackName('payments')]: { state: 'owned', accountKeys: [] }, [projectStackName('manual')]: { state: 'owned', accountKeys: [] },
  } }, accounts: {}, stacks: { [ROOT_INVENTORY_STACK]: rootStack,
    [projectStackName('payments')]: stack(projectStackName('payments'), 'ProjectOU', 'Payments', payments, applications),
    [projectStackName('manual')]: stack(projectStackName('manual'), 'ProjectOU', 'Manual', manual, applications),
  } };
  const config = validateOrganizationConfig({ ...example, projects: ['payments', 'manual'].map((key) => ({ key, templateVersion: '1.0',
    scps: ['identity.deny-iam-user-create'], repository: key, environments: {} })) });
  const live: ScpHierarchy = { rootId: root, scpEnabled: true, ous: [
    { id: applications, parentId: root, name: 'Applications' }, { id: payments, parentId: applications, name: 'Payments' },
    { id: manual, parentId: applications, name: 'Manual' }, { id: 'ou-demo-import01', parentId: root, name: 'Imports' },
  ], accounts: [{ id: installation.managementAccountId, parentId: root }, { id: source, parentId: root },
    { id: beta, parentId: payments }, { id: retained, parentId: payments }, { id: imported, parentId: 'ou-demo-import01' }] };
  return { installation, inventory, config, live };
}
