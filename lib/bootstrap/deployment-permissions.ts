import * as iam from 'aws-cdk-lib/aws-iam';
import { MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { MONTHLY_BUDGET_RESOURCE_PATTERN } from '../config/names.js';

const requirements = {
  'inventory-read': ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources'],
  'inventory-write': ['cloudformation:CreateChangeSet', 'cloudformation:DescribeChangeSet', 'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:TagResource', 'cloudformation:UntagResource'],
  'inventory-list': ['cloudformation:ListStacks'],
  'assignment-stack-delete': ['cloudformation:DeleteStack'],
  'assignment-create': ['sso:CreateAccountAssignment', 'sso:DescribeAccountAssignmentCreationStatus'],
  'assignment-read': ['sso:ListAccountAssignments'],
  'assignment-delete': ['sso:DeleteAccountAssignment', 'sso:DescribeAccountAssignmentDeletionStatus'],
  'permission-set-create': ['sso:CreatePermissionSet', 'sso:PutInlinePolicyToPermissionSet', 'sso:AttachManagedPolicyToPermissionSet', 'sso:TagResource'],
  'permission-set-read': ['sso:DescribePermissionSet', 'sso:ListManagedPoliciesInPermissionSet', 'sso:ListCustomerManagedPolicyReferencesInPermissionSet', 'sso:GetPermissionsBoundaryForPermissionSet', 'sso:GetInlinePolicyForPermissionSet', 'sso:ListTagsForResource'],
  // Provider reconciliation deletes an omitted optional permissions boundary;
  // not configuring a boundary does not eliminate this update-time operation.
  'permission-set-update': ['sso:UpdatePermissionSet', 'sso:AttachManagedPolicyToPermissionSet', 'sso:DetachManagedPolicyFromPermissionSet', 'sso:PutInlinePolicyToPermissionSet', 'sso:DeleteInlinePolicyFromPermissionSet', 'sso:DeletePermissionsBoundaryFromPermissionSet', 'sso:TagResource', 'sso:UntagResource'],
  'permission-set-delete': ['sso:DeletePermissionSet'],
  'permission-set-provision': ['sso:ProvisionPermissionSet', 'sso:DescribePermissionSetProvisioningStatus'],
  'management-role-provision': ['iam:CreateRole', 'iam:UpdateRole', 'iam:UpdateRoleDescription', 'iam:UpdateAssumeRolePolicy', 'iam:DeleteRole', 'iam:GetRole', 'iam:GetRolePolicy', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:ListAttachedRolePolicies', 'iam:ListRolePolicies', 'iam:PutRolePolicy', 'iam:DeleteRolePolicy', 'iam:TagRole', 'iam:UntagRole'],
  'management-iam-list': ['iam:ListRoles', 'iam:ListPolicies'],
  'management-saml': ['iam:GetSAMLProvider', 'iam:CreateSAMLProvider', 'iam:UpdateSAMLProvider'],
  'budgets': ['budgets:ViewBudget', 'budgets:ModifyBudget', 'budgets:ListTagsForResource', 'budgets:TagResource', 'budgets:UntagResource'],
  'billing-view-read': ['billing:GetBillingViewData'],
  'preflight': ['organizations:DescribeOrganization', 'organizations:ListRoots', 'organizations:ListAccounts', 'organizations:DescribeAccount', 'organizations:ListDelegatedAdministrators'],
  'scp-evidence-read': ['organizations:ListPoliciesForTarget'],
  'identity-discovery': ['sso:ListInstances'],
  'identity-region-read': ['sso:ListRegions'],
  'permission-set-list': ['sso:ListPermissionSets'],
  'identitystore-read': ['identitystore:DescribeGroup', 'identitystore:GetGroupId', 'identitystore:ListGroups'],
  'organization-topology': ['organizations:CreateOrganizationalUnit', 'organizations:DescribeOrganizationalUnit', 'organizations:UpdateOrganizationalUnit', 'organizations:DeleteOrganizationalUnit', 'organizations:ListParents', 'organizations:ListChildren', 'organizations:ListOrganizationalUnitsForParent', 'organizations:ListAccountsForParent', 'organizations:ListTagsForResource', 'organizations:TagResource', 'organizations:UntagResource', 'organizations:CreateAccount', 'organizations:DescribeCreateAccountStatus', 'organizations:MoveAccount', 'organizations:ListPolicies', 'organizations:DescribePolicy', 'organizations:CreatePolicy', 'organizations:UpdatePolicy', 'organizations:DeletePolicy', 'organizations:AttachPolicy', 'organizations:DetachPolicy', 'organizations:ListTargetsForPolicy', 'organizations:EnablePolicyType'],
  'member-assumption': ['sts:AssumeRole'],
  'cloudtrail-trail': ['cloudtrail:CreateTrail', 'cloudtrail:UpdateTrail', 'cloudtrail:StartLogging', 'cloudtrail:PutEventSelectors',
    'cloudtrail:GetTrail', 'cloudtrail:GetTrailStatus', 'cloudtrail:GetEventSelectors', 'cloudtrail:AddTags', 'cloudtrail:RemoveTags', 'cloudtrail:ListTags'],
  'cloudtrail-provider-read': ['cloudtrail:GetEventConfiguration', 'cloudtrail:GetInsightSelectors'],
  'cloudtrail-provider-describe': ['cloudtrail:DescribeTrails'],
  'cloudtrail-service-role-read': ['iam:GetRole'],
  'cloudtrail-trusted-access-read': ['organizations:ListAWSServiceAccessForOrganization'],
} satisfies Record<string, readonly string[]>;

/** Same operation groups construct the real policy, not a test-only action mirror. */
export const MANAGEMENT_OPERATION_REQUIREMENTS: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(Object.entries(requirements).map(([name, actions]) => [name, Object.freeze(actions)])),
);

/** Provider references and retrieval date are recorded in provider-permissions.json. */
export function managementPermissionStatements(input: { partition: string; accountId: string; region: string }): iam.PolicyStatement[] {
  const { partition, accountId, region } = input;
  const actions = (...groups: (keyof typeof requirements)[]) => [...new Set(groups.flatMap((name) => requirements[name]))];
  const grant = (groups: (keyof typeof requirements)[], resources: string[]) => new iam.PolicyStatement({ actions: actions(...groups), resources });
  const stack = `arn:${partition}:cloudformation:${region}:${accountId}:stack`;
  const trail = `arn:${partition}:cloudtrail:${region}:${accountId}:trail/OrgForgeOrganizationTrail`;
  const cloudTrailService = 'cloudtrail.amazonaws.com';
  const serviceRole = `arn:${partition}:iam::${accountId}:role/aws-service-role`;
  const cloudTrailRole = `${serviceRole}/${cloudTrailService}/AWSServiceRoleForCloudTrail`;
  const instanceAndSets = [`arn:${partition}:sso:::instance/*`, `arn:${partition}:sso:::permissionSet/*/*`];
  const reservedRoles = [
    `arn:${partition}:iam::${accountId}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_*`,
    `arn:${partition}:iam::${accountId}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_*`,
  ];
  return [
    grant(['preflight', 'organization-topology', 'scp-evidence-read'], ['*']),
    // Change-set APIs authorize against the stack ARN, not a changeSet ARN.
    grant(['inventory-read', 'inventory-write'], [`${stack}/OrgForge*/*`]),
    grant(['inventory-list'], ['*']),
    grant(['assignment-stack-delete'], [`${stack}/${MGMT_ASSIGNMENTS_STACK}/*`]),
    grant(['identity-discovery'], ['*']),
    // Confirm the Identity Center primary Region before excepting the archive admin role path.
    new iam.PolicyStatement({ actions: actions('identity-region-read'), resources: [`arn:${partition}:sso:::instance/*`],
      conditions: { StringEquals: { 'aws:RequestedRegion': region } } }),
    grant(['permission-set-list'], [`arn:${partition}:sso:::instance/*`]),
    grant(['permission-set-create', 'permission-set-read', 'permission-set-update', 'permission-set-delete'], instanceAndSets),
    // Sets provisioned in management require management execution for ALL
    // assignments, including member targets. This broadens only SSO account
    // resources; cross-account IAM/CloudFormation authority is unchanged.
    grant(['assignment-create', 'assignment-read', 'assignment-delete'], [...instanceAndSets, `arn:${partition}:sso:::account/*`]),
    // Owned OrganizationAdmin is also provisioned in member accounts. Provider
    // updates reprovision ALL_PROVISIONED_ACCOUNTS, not just management.
    grant(['permission-set-provision'], [...instanceAndSets, `arn:${partition}:sso:::account/*`]),
    grant(['management-role-provision'], reservedRoles),
    grant(['management-iam-list'], ['*']),
    grant(['management-saml'], [`arn:${partition}:iam::${accountId}:saml-provider/AWSSSO_*_DO_NOT_DELETE`]),
    new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: reservedRoles,
      conditions: { StringEquals: { 'iam:PassedToService': 'sso.amazonaws.com' } } }),
    grant(['budgets'], [`arn:${partition}:budgets::${accountId}:budget/${MONTHLY_BUDGET_RESOURCE_PATTERN}`]),
    grant(['billing-view-read'], [`arn:${partition}:billing::${accountId}:billingview/*`]),
    grant(['identitystore-read'], ['*']),
    grant(['member-assumption'], [`arn:${partition}:iam::*:role/OrganizationAccountAccessRole`]),
    grant(['cloudtrail-trail', 'cloudtrail-provider-read'], [trail]),
    // Only the native CloudFormation provider needs DescribeTrails; the application uses exact GetTrail.
    grant(['cloudtrail-provider-describe', 'cloudtrail-trusted-access-read'], ['*']),
    grant(['cloudtrail-service-role-read'], [`${serviceRole}/organizations.amazonaws.com/AWSServiceRoleForOrganizations`, cloudTrailRole]),
    new iam.PolicyStatement({ actions: ['organizations:EnableAWSServiceAccess'], resources: ['*'],
      conditions: { StringEquals: { 'organizations:ServicePrincipal': cloudTrailService } } }),
    new iam.PolicyStatement({ actions: ['iam:CreateServiceLinkedRole'],
      resources: [cloudTrailRole],
      conditions: { StringEquals: { 'iam:AWSServiceName': cloudTrailService } } }),
  ];
}
