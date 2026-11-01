import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import { foundationEmail, type OrganizationConfig } from '../config/schema.js';
import { managementSynthesizer } from './management-synthesizer.js';
import { managementPermissionStatements } from '../bootstrap/deployment-permissions.js';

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
    infraOu.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    appsOu.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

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
    for (const statement of managementPermissionStatements({ partition: this.partition, accountId: this.account, region: this.region })) {
      deploymentRole.addToPolicy(statement);
    }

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
