import { IMPORT_DEPLOYMENT_ROLE, IMPORT_STACK_SET, memberEntryRoleName, type ImportBinding } from './contracts.js';

export const IMPORT_SETUP_FUNCTION = 'OrgForgeImportSetup';
export const IMPORT_SETUP_ALIAS = 'live';
export interface PolicyStatementSpec { actions: string[]; resources: string[]; effect?: 'Deny'; conditions?: Record<string, Record<string, string | string[] | boolean>> }

/** AWS CloudFormation service authorization reference: operations, resource ARNs and TargetRegion. */
export function importControlPolicy(b: ImportBinding): { activation: PolicyStatementSpec[]; deployment: PolicyStatementSpec[] } {
  const cf = `arn:aws:cloudformation:${b.homeRegion}:${b.managementAccountId}`;
  const org = `arn:aws:organizations::${b.managementAccountId}`;
  const set = `${cf}:stackset/${IMPORT_STACK_SET}:*`;
  const instance = '${aws:PrincipalTag/org-forge:import-sso-instance}';
  const adminSet = '${aws:PrincipalTag/org-forge:import-sso-admin-set}';
  const debugSet = '${aws:PrincipalTag/org-forge:import-sso-debug-set}';
  const sso = [`arn:aws:sso:::instance/${instance}`, `arn:aws:sso:::permissionSet/${instance}/${adminSet}`,
    `arn:aws:sso:::permissionSet/${instance}/${debugSet}`, 'arn:aws:sso:::account/*'];
  const assignmentWrites = ['sso:CreateAccountAssignment', 'sso:DeleteAccountAssignment'];
  const orgAccount = `${org}:account/${b.organizationId}/*`;
  const orgRoot = `${org}:root/${b.organizationId}/*`;
  const orgOu = `${org}:ou/${b.organizationId}/*`;
  const readStacks = ['DescribeStacks', 'DescribeStackEvents', 'GetTemplate', 'ListStackResources'];
  const writes = ['CreateChangeSet', 'DescribeChangeSet', 'ExecuteChangeSet', 'DeleteChangeSet', 'TagResource', 'UntagResource'];
  const stack = (name: string) => `${cf}:stack/${name}/*`;
  const scoped = (actions: string[], resources: string[]): PolicyStatementSpec => ({ actions, resources });
  const roleService = 'stacksets.cloudformation.amazonaws.com';
  const slr = `arn:aws:iam::${b.managementAccountId}:role/aws-service-role/${roleService}/AWSServiceRoleForCloudFormationStackSetsOrgAdmin`;
  const regions = { 'ForAllValues:StringEquals': { 'cloudformation:TargetRegion': [b.homeRegion] }, Null: { 'cloudformation:TargetRegion': false } };
  return {
    activation: [
      scoped(['organizations:DescribeOrganization'], ['*']),
      scoped(['organizations:DescribeAccount'], [`${org}:account/${b.organizationId}/*`]),
      scoped(['cloudformation:DescribeOrganizationsAccess', 'cloudformation:ActivateOrganizationsAccess'], ['*']),
      scoped(['iam:GetRole'], [slr]),
      { ...scoped(['iam:CreateServiceLinkedRole'], [slr]), conditions: { StringEquals: { 'iam:AWSServiceName': roleService } } },
      { ...scoped(['organizations:EnableAWSServiceAccess'], ['*']), conditions: { StringEquals: { 'organizations:ServicePrincipal': roleService } } },
      scoped(['cloudformation:DescribeStackSet', 'cloudformation:TagResource'], [set]),
      { ...scoped(['cloudformation:CreateStackSet'], ['*']), conditions: { StringEquals: { 'aws:RequestTag/org-forge:import-installation': b.installationId, 'aws:RequestedRegion': b.homeRegion } } },
      scoped(['cloudformation:DescribeStacks', 'cloudformation:GetTemplate'], [stack('OrgForgeAccessOwnershipStack')]),
      scoped(['sso:ListInstances'], ['*']),
      { ...scoped(['iam:TagRole'], [`arn:aws:iam::${b.managementAccountId}:role/${IMPORT_DEPLOYMENT_ROLE}`]),
        conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': ['org-forge:import-sso-instance', 'org-forge:import-sso-admin-set', 'org-forge:import-sso-debug-set'] },
          StringLike: { 'aws:RequestTag/org-forge:import-sso-instance': `ssoins-${'?'.repeat(16)}`, 'aws:RequestTag/org-forge:import-sso-admin-set': `ps-${'?'.repeat(16)}` },
          StringLikeIfExists: { 'aws:RequestTag/org-forge:import-sso-debug-set': `ps-${'?'.repeat(16)}` } } },
    ],
    deployment: [
      scoped(['cloudformation:DescribeOrganizationsAccess', 'cloudformation:ListStacks', 'organizations:DescribeOrganization',
        'organizations:ListRoots', 'organizations:ListAccounts', 'sso:ListInstances'], ['*']),
      scoped(['organizations:DescribeAccount', 'organizations:ListParents'], [orgAccount, orgOu]),
      scoped(['organizations:MoveAccount'], [orgAccount, orgRoot, orgOu]),
      scoped(['organizations:ListOrganizationalUnitsForParent', 'organizations:CreateOrganizationalUnit', 'organizations:ListAccountsForParent',
        'organizations:DescribeOrganizationalUnit', 'organizations:ListTagsForResource', 'organizations:TagResource',
        'organizations:UntagResource', 'organizations:UpdateOrganizationalUnit'], [orgRoot, orgOu]),
      scoped(readStacks.map((a) => `cloudformation:${a}`), [stack('OrgForge*')]),
      scoped(writes.map((a) => `cloudformation:${a}`), [stack('OrgForgeImportOu-*'), stack('OrgForgeImportAccess-*')]),
      { ...scoped(assignmentWrites, [`arn:aws:sso:::account/${b.managementAccountId}`]), effect: 'Deny' },
      scoped(['sso:ListAccountAssignments', ...assignmentWrites,
        'sso:DescribeAccountAssignmentCreationStatus', 'sso:DescribeAccountAssignmentDeletionStatus'], sso),
      scoped(['cloudformation:DescribeStackSet', 'cloudformation:DescribeStackInstance', 'cloudformation:DescribeStackSetOperation',
        'cloudformation:ListStackSetOperationResults'], [set]),
      { ...scoped(['cloudformation:CreateStackInstances'], [`${cf}:stackset-target/*/r-*`]), effect: 'Deny' },
      { ...scoped(['cloudformation:CreateStackInstances'], [set, `${cf}:stackset-target/*/ou-*`, `${cf}:stackset-target/*/????????????`,
        `arn:aws:cloudformation:${b.homeRegion}::type/resource/AWS-IAM-Role`, `${cf}:type/resource/AWS-IAM-Role`]), conditions: regions },
      scoped(['sts:AssumeRole'], [`arn:aws:iam::*:role/${memberEntryRoleName('imported')}`]),
      scoped(['lambda:InvokeFunction'], [`arn:aws:lambda:${b.homeRegion}:${b.managementAccountId}:function:${IMPORT_SETUP_FUNCTION}:${IMPORT_SETUP_ALIAS}`]),
    ],
  };
}
