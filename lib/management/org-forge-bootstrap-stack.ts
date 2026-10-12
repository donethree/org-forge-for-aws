import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import type { OrganizationConfig } from '../config/schema.js';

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
    super(scope, id, props);
    const { config, rootId } = props;

    const infraOu = new org.CfnOrganizationalUnit(this, 'InfrastructureOU', {
      name: 'Infrastructure',
      parentId: rootId,
    });
    const appsOu = new org.CfnOrganizationalUnit(this, 'ApplicationsOU', {
      name: 'Applications',
      parentId: rootId,
    });

    const foundationEmail = (accountName: string) =>
      `${config.accountEmail.localPartPrefix}+${accountName}@${config.accountEmail.domain}`;

    const infra = new org.CfnAccount(this, 'OrgInfraAccount', {
      accountName: config.foundation.orgInfra.accountName,
      email: foundationEmail(config.foundation.orgInfra.accountName),
      parentIds: [infraOu.ref],
    });
    const source = new org.CfnAccount(this, 'SourceAccount', {
      accountName: config.foundation.source.accountName,
      email: foundationEmail(config.foundation.source.accountName),
      parentIds: [infraOu.ref],
    });
    // Account creation is throttled: serialize within the stack.
    source.addResourceDependency(infra);
    infra.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    source.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // Late binding (follow-on plan): org-infra does not exist yet, so both
    // roles initially trust the management account only. A second change set
    // narrows trust to the exact org-infra CodeBuild role before first use.
    new iam.Role(this, 'OrgForgeDeploymentRole', {
      roleName: 'OrgForgeDeploymentRole',
      assumedBy: new iam.AccountRootPrincipal(),
      description: 'Assumed by the org-infra pipeline to deploy approved management stacks',
    });
    new iam.Role(this, 'OrgForgeCfnExecutionRole', {
      roleName: 'OrgForgeCfnExecutionRole',
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
      description: 'CloudFormation service role for Organizations resources',
    });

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
