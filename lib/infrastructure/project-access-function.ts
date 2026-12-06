import { Duration } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';
import { PROJECT_ACCESS_FUNCTION } from '../project-access/invocation.js';
import { PROJECT_ACCESS_BINDING_PARAMETER, projectAccessOwnerTag } from '../project-access/model.cjs';
import { PROJECT_ACCESS_TIMEOUT_SECONDS } from '../project-access/transport.js';
import type { OrganizationPipelineBinding } from './pipeline-binding.js';

const INSTANCE = 'arn:aws:sso:::instance/*';
const SET = 'arn:aws:sso:::permissionSet/*/*';
const ACCOUNT = 'arn:aws:sso:::account/*';

function parameterArn(binding: OrganizationPipelineBinding): string {
  return `arn:aws:ssm:${binding.homeRegion}:${binding.orgInfraAccountId}:parameter${PROJECT_ACCESS_BINDING_PARAMETER}`;
}

/** Attach as a separate L1 policy; do not add it to the role's policy dependencies. */
export function addProjectAccessReconcilePolicy(scope: Construct, binding: OrganizationPipelineBinding,
  roleName: string, projectArn: string, versionArn: string): void {
  const pin = parameterArn(binding);
  const statement = (Action: string, Resource: string) => ({ Effect: 'Allow', Action, Resource,
    Condition: { ArnEquals: { 'codebuild:ProjectArn': projectArn } } });
  new iam.CfnPolicy(scope, 'OrgForgeProjectAccessReconcilePolicy', { policyName: 'OrgForgeProjectAccessReconcile', roles: [roleName], policyDocument: {
    Version: '2012-10-17', Statement: [
      statement('ssm:GetParameter', pin), statement('ssm:PutParameter', pin), statement('lambda:InvokeFunction', versionArn),
      { ...statement('sso:ListPermissionSets', INSTANCE), Condition: {
        ArnEquals: { 'codebuild:ProjectArn': projectArn }, StringEquals: { 'aws:RequestedRegion': binding.homeRegion },
      } },
      ...['ssm:Overwrite', 'ssm:Policies'].map((key) => ({ Effect: 'Deny', Action: 'ssm:PutParameter', Resource: pin,
        Condition: { StringEquals: { [key]: 'true' } } })),
    ],
  } });
}

export function createProjectAccessWriter(scope: Construct, binding: OrganizationPipelineBinding): lambda.Version {
  const { version, installationId, managementAccountId, orgInfraAccountId, homeRegion } = binding;
  const writer = new NodejsFunction(scope, 'ProjectAccessWriter', {
    functionName: PROJECT_ACCESS_FUNCTION, runtime: lambda.Runtime.NODEJS_22_X, handler: 'handler',
    entry: fileURLToPath(new URL('../project-access/handler.cjs', import.meta.url)),
    depsLockFilePath: fileURLToPath(new URL('../../pnpm-lock.yaml', import.meta.url)),
    bundling: { externalModules: [], minify: true, target: 'node22' },
    timeout: Duration.seconds(PROJECT_ACCESS_TIMEOUT_SECONDS),
    environment: { ORG_FORGE_PROJECT_ACCESS_CORE: JSON.stringify({ version, installationId, managementAccountId, orgInfraAccountId, homeRegion }) },
  });

  const region = { StringEquals: { 'aws:RequestedRegion': homeRegion } };
  const ownerValues = [`${installationId}/project/*`, `${installationId}/shared/*`];
  const grant = (actions: string[], resources: string[], conditions: Record<string, unknown> = region) =>
    writer.addToRolePolicy(new iam.PolicyStatement({ actions, resources, conditions }));
  grant(['ssm:GetParameter'], [parameterArn(binding)]);
  grant(['identitystore:ListGroups', 'identitystore:DescribeGroup', 'identitystore:CreateGroup'],
    [`arn:aws:identitystore::${managementAccountId}:identitystore/*`, 'arn:aws:identitystore:::group/*']);
  grant(['sso:ListPermissionSets', 'sso:ListAccountAssignmentCreationStatus', 'sso:DescribeAccountAssignmentCreationStatus'], [INSTANCE]);
  grant(['sso:DescribePermissionSet', 'sso:ListTagsForResource', 'sso:GetInlinePolicyForPermissionSet', 'sso:ListManagedPoliciesInPermissionSet',
    'sso:ListCustomerManagedPolicyReferencesInPermissionSet', 'sso:GetPermissionsBoundaryForPermissionSet',
    'sso:ListAccountsForProvisionedPermissionSet', 'sso:ListAccountAssignments', 'sso:ListPermissionSetsProvisionedToAccount'], [INSTANCE, SET, ACCOUNT]);
  grant(['sso:CreatePermissionSet', 'sso:TagResource'], [INSTANCE, SET], { ...region,
    StringLike: { [`aws:RequestTag/${projectAccessOwnerTag}`]: ownerValues },
    'ForAllValues:StringEquals': { 'aws:TagKeys': [projectAccessOwnerTag] },
  });
  const setWrites = ['sso:PutInlinePolicyToPermissionSet', 'sso:AttachManagedPolicyToPermissionSet'];
  grant([...setWrites, 'sso:CreateAccountAssignment'], [INSTANCE]);
  grant([...setWrites, 'sso:CreateAccountAssignment'], [SET], { ...region, StringLike: { [`aws:ResourceTag/${projectAccessOwnerTag}`]: ownerValues } });
  grant(['sso:CreateAccountAssignment'], [ACCOUNT]);
  writer.addToRolePolicy(new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['sso:CreateAccountAssignment'],
    resources: [managementAccountId, orgInfraAccountId].map((account) => `arn:aws:sso:::account/${account}`) }));
  return writer.currentVersion;
}
