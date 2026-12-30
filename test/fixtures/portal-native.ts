import { assignmentLogicalId } from '../../lib/access/assignment-stack.js';
import { DELEGATED_ACCESS_STACK, groupOutputKey, MGMT_ASSIGNMENTS_STACK, MGMT_OWNERSHIP_STACK, permissionSetOutputKey } from '../../lib/access/permission-set-outputs.js';
import type { DeploymentTarget } from '../../lib/pipeline/deployment-target.js';
import { parseInventoryManifest, type CfnTemplate, type InventoryManifest, type OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { nativeContext } from './native-context.js';
import { inventorySnapshots } from './inventory.js';

export const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
export const permissionSetArn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
export const groupId = 'b08e237c-c5c0-43c4-a30c-8994805d3598';
export const identityStoreId = 'd-1234567890';
export const identityCenterRegion = 'eu-west-1';

export function portalNativeFixture() {
  const { config } = nativeContext(true, false);
  const { snapshots, manifest } = inventorySnapshots();
  const root: InventoryManifest = { ...parseInventoryManifest(manifest), targets: [], targetStates: {} };
  snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = root;
  const { installationId, managementAccountId, homeRegion } = root.installation;
  const orgInfraAccountId = '222222222222';
  const member: Record<string, OwnedStackSnapshot> = {};
  const add = (kind: 'management' | 'member', stackName: string, purpose: DeploymentTarget['purpose'], template: CfnTemplate,
    outputs: Record<string, string>, physicalIds: Record<string, string>) => {
    const accountId = kind === 'management' ? managementAccountId : orgInfraAccountId;
    const key = `${kind}/${accountId}/${homeRegion}/${stackName}`;
    root.targets!.push({ kind, key, accountId, stackName, region: homeRegion, purpose, action: 'deploy', updateOwner: purpose === 'pipeline' ? 'cdk-self-mutation' : 'foundation' });
    root.targetStates![key] = { state: 'owned' };
    if (kind === 'management') root.stacks[stackName] = { state: 'owned', accountKeys: [] };
    (kind === 'management' ? snapshots : member)[stackName] = {
      stackId: `arn:aws:cloudformation:${homeRegion}:${accountId}:stack/${stackName}/e84e363a-c425-4e95-ab8e-51c94249abb1`, stackName,
      tags: { 'org-forge:installation': installationId }, status: 'UPDATE_COMPLETE', template, outputs, physicalIds,
    };
  };
  const setOutput = permissionSetOutputKey('OrganizationAdmin');
  const groupOutput = groupOutputKey('OrgAdmins');
  add('management', MGMT_OWNERSHIP_STACK, 'identity-resources', {
    Resources: { AdminSet: { Type: 'AWS::SSO::PermissionSet', Properties: { Name: 'OrganizationAdmin', InstanceArn: instanceArn } } },
    Outputs: { [setOutput]: { Value: { 'Fn::GetAtt': ['AdminSet', 'PermissionSetArn'] } } },
  }, { [setOutput]: permissionSetArn }, { AdminSet: `${permissionSetArn}|${instanceArn}` });
  add('member', DELEGATED_ACCESS_STACK, 'identity-resources', {
    Resources: { AdminGroup: { Type: 'AWS::IdentityStore::Group', Properties: { DisplayName: 'OrgAdmins', IdentityStoreId: identityStoreId } } },
    Outputs: { [groupOutput]: { Value: { 'Fn::GetAtt': ['AdminGroup', 'GroupId'] } } },
  }, { [groupOutput]: groupId }, { AdminGroup: `${groupId}|${identityStoreId}` });
  const logicalId = assignmentLogicalId({ group: 'OrgAdmins', permissionSet: 'OrganizationAdmin', targetAccountId: orgInfraAccountId });
  const tuple = { PrincipalType: 'GROUP', PrincipalId: groupId, AccountId: orgInfraAccountId, PermissionSetArn: permissionSetArn };
  add('management', MGMT_ASSIGNMENTS_STACK, 'assignments', { Resources: {
    [logicalId]: { Type: 'AWS::SSO::Assignment', Properties: {
      PrincipalType: 'GROUP', PrincipalId: groupId, InstanceArn: instanceArn, PermissionSetArn: permissionSetArn, TargetType: 'AWS_ACCOUNT', TargetId: orgInfraAccountId,
    } },
  } }, {}, { [logicalId]: `${groupId}|GROUP|${orgInfraAccountId}|AWS_ACCOUNT|${permissionSetArn}|${instanceArn}` });
  add('member', 'OrganizationPipelineStack', 'pipeline', { Resources: {
    Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'OrgForgeOrganizationPipeline' } },
  } }, {}, { Pipeline: 'OrgForgeOrganizationPipeline' });

  return { root, config, snapshots, member, tuple, logicalId, setOutput, groupOutput, options: {
    installation: root.installation, orgInfraAccountId,
    config, identityCenter: { instanceArn, identityStoreId, region: identityCenterRegion, ownerAccountId: managementAccountId },
    inventoryReader: {
      async readStack(name: string) { return structuredClone(snapshots[name] ?? null); },
      async listOwnedStackNames() { return Object.keys(snapshots); },
    },
    async readMemberStack(target: DeploymentTarget) { return structuredClone(member[target.stackName] ?? null); },
    async readAccount(accountId: string) { return { accountId, state: 'ACTIVE' }; },
    async readAssignments() { return { AccountAssignments: [tuple] }; },
  } };
}
