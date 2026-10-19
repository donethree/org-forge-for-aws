import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import { foundationEmail, type OrganizationConfig } from '../config/schema.js';
import { managementSynthesizer } from './management-synthesizer.js';

export interface OrgForgeBootstrapStackProps extends cdk.StackProps {
  config: OrganizationConfig;
  /** AWS Organizations root ID (discovered via `list-roots`, never invented). */
  rootId: string;
}

/**
 * First and only toolkit-free management stack: foundational OUs, the
 * `org-infra` + `source` accounts, and the two cross-account roles.
 * Asset-free by construction (no CDK assets) so it deploys via direct
 * CloudFormation APIs with no CDKToolkit in the management account.
 */
export class OrgForgeBootstrapStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeBootstrapStackProps) {
    super(scope, id, {
      synthesizer: managementSynthesizer(),
      ...props,
    });
    const { config, rootId } = props;

    const infraOu = new org.CfnOrganizationalUnit(this, 'InfrastructureOU', {
      name: 'Infrastructure',
      parentId: rootId,
    });
    const appsOu = new org.CfnOrganizationalUnit(this, 'ApplicationsOU', {
      name: 'Applications',
      parentId: rootId,
    });

    const foundationEmailFor = (accountName: string) => foundationEmail(config.accountEmail, accountName);

    const infra = new org.CfnAccount(this, 'OrgInfraAccount', {
      accountName: config.foundation.orgInfra.accountName,
      email: foundationEmailFor(config.foundation.orgInfra.accountName),
      parentIds: [infraOu.ref],
    });
    const source = new org.CfnAccount(this, 'SourceAccount', {
      accountName: config.foundation.source.accountName,
      email: foundationEmailFor(config.foundation.source.accountName),
      parentIds: [infraOu.ref],
    });
    // Account creation is throttled: serialize within the stack.
    source.addResourceDependency(infra);
    infra.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    source.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // Late binding (follow-on plan): org-infra does not exist yet, so both
    // roles initially trust the management account only. A second change set
    // narrows trust to the exact org-infra CodeBuild role before first use.
    const deploymentRole = new iam.Role(this, 'OrgForgeDeploymentRole', {
      roleName: 'OrgForgeDeploymentRole',
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Assumed by the org-infra deploy build to run the phase-2 loop',
    });
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'organizations:DescribeOrganization',
          'organizations:ListRoots',
          'organizations:ListAccounts',
          'organizations:DescribeAccount',
          'organizations:CreateOrganizationalUnit',
          'organizations:DescribeOrganizationalUnit',
          'organizations:UpdateOrganizationalUnit',
          'organizations:DeleteOrganizationalUnit',
          'organizations:ListParents',
          'organizations:ListChildren',
          'organizations:ListAccountsForParent',
          'organizations:ListTagsForResource',
          'organizations:TagResource',
          'organizations:UntagResource',
          'organizations:CreateAccount',
          'organizations:DescribeCreateAccountStatus',
          'organizations:MoveAccount',
          'organizations:ListPolicies',
          'organizations:DescribePolicy',
          'organizations:CreatePolicy',
          'organizations:UpdatePolicy',
          'organizations:DeletePolicy',
          'organizations:AttachPolicy',
          'organizations:DetachPolicy',
          'organizations:ListTargetsForPolicy',
          'organizations:EnablePolicyType',
        ],
        resources: ['*'],
      }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources', 'cloudformation:CreateChangeSet', 'cloudformation:DescribeChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:ExecuteChangeSet'],
        resources: [
          `arn:${this.partition}:cloudformation:*:${this.account}:stack/OrgForge*/*`,
          `arn:${this.partition}:cloudformation:*:${this.account}:changeSet/org-forge-*/*`,
        ],
      }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'sso:ListInstances',
          'sso:CreatePermissionSet',
          'sso:DescribePermissionSet',
          'sso:UpdatePermissionSet',
          'sso:DeletePermissionSet',
          'sso:AttachManagedPolicyToPermissionSet',
          'sso:DetachManagedPolicyFromPermissionSet',
          'sso:ListAccountAssignments',
          'sso:CreateAccountAssignment',
          'sso:DeleteAccountAssignment',
          'sso:DescribeAccountAssignmentCreationStatus',
          'sso:DescribeAccountAssignmentDeletionStatus',
        ],
        resources: ['*'],
      }),
    );
    // Identity Center account assignments provision reserved SSO roles in the
    // management account; the deployment build must manage those paths.
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'iam:CreateRole',
          'iam:UpdateRole',
          'iam:DeleteRole',
          'iam:GetRole',
          'iam:AttachRolePolicy',
          'iam:DetachRolePolicy',
          'iam:ListAttachedRolePolicies',
          'iam:TagRole',
          'iam:UntagRole',
        ],
        resources: [
          `arn:${this.partition}:iam::${this.account}:role/aws-reserved/sso.amazonaws.com/*`,
          `arn:${this.partition}:iam::${this.account}:role/aws-reserved/sso/*/AWSReservedSSO_*`,
        ],
      }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['cloudformation:ListStacks'], resources: ['*'] }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['iam:ListRoles'], resources: ['*'] }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [
          `arn:${this.partition}:iam::${this.account}:role/aws-reserved/sso.amazonaws.com/*`,
          `arn:${this.partition}:iam::${this.account}:role/aws-reserved/sso/*/AWSReservedSSO_*`,
        ],
        conditions: { StringEquals: { 'iam:PassedToService': 'sso.amazonaws.com' } },
      }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['budgets:ViewBudget', 'budgets:ModifyBudget', 'budgets:ListTagsForResource', 'budgets:TagResource', 'budgets:UntagResource'], resources: ['*'] }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['identitystore:DescribeGroup', 'identitystore:GetGroupId', 'identitystore:ListGroups'],
        resources: ['*'],
      }),
    );
    deploymentRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: ['arn:aws:iam::*:role/OrganizationAccountAccessRole'],
      }),
    );

    new cdk.CfnOutput(this, 'RootId', { value: rootId });
    new cdk.CfnOutput(this, 'OrgInfraAccountId', { value: infra.attrAccountId });
    new cdk.CfnOutput(this, 'SourceAccountId', { value: source.attrAccountId });
    new cdk.CfnOutput(this, 'InfrastructureOuId', {
      value: infraOu.ref,
      exportName: 'OrgForge-InfrastructureOuId',
    });
    new cdk.CfnOutput(this, 'ApplicationsOuId', {
      value: appsOu.ref,
      exportName: 'OrgForge-ApplicationsOuId',
    });
  }
}
