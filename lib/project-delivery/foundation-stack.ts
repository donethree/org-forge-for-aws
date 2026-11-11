import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { parseDeliveryContract, deliveryContractDigest } from './contract.js';
import { deliveryNames } from './names.js';
import { sourceProjectStatements } from './permissions.js';
import type { ProjectDeliveryContract } from './types.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface ProjectFoundationStackProps extends StackProps { contract: ProjectDeliveryContract }
export class ProjectFoundationStack extends Stack {
  constructor(scope: Construct, id: string, props: ProjectFoundationStackProps) {
    const c = parseDeliveryContract(props.contract); const n = deliveryNames(c.installationId, c.projectKey);
    if (props.env?.account !== undefined && props.env.account !== c.source.accountId || props.env?.region !== undefined && props.env.region !== c.source.homeRegion ||
        props.stackName !== undefined && props.stackName !== c.source.foundationStackName) throw new Error('project foundation environment/native identity mismatch');
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer(),
      stackName: c.source.foundationStackName, env: { account: c.source.accountId, region: c.source.homeRegion } });
    Tags.of(this).add('org-forge:installation', c.installationId); Tags.of(this).add('org-forge:project', c.projectKey);
    this.templateOptions.metadata = { OrgForgeDeliveryFoundation: { version: 3, installationId: c.installationId, projectKey: c.projectKey,
      authorRoleName: n.authorRoleName, sourceDeploymentRoleName: n.sourceDeploymentRoleName } };
    const document = (Statement: any[]) => ({ Version: '2012-10-17', Statement });
    const root = (account: string) => ({ AWS: `arn:aws:iam::${account}:root` });
    const authorTrust = document([
      { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: root(c.source.accountId), Condition: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${c.source.accountId}:role/OrganizationAccountAccessRole` } } },
      { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: root(c.source.accountId), Condition: { ArnLike: { 'aws:PrincipalArn': [
        `arn:aws:iam::${c.source.accountId}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_OrganizationAdmin_*`,
        `arn:aws:iam::${c.source.accountId}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_OrganizationAdmin_*`,
      ] } } },
      ...Object.values(c.members).flatMap((m) => m.authorBridgeRoleArn ? [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: root(m.accountId),
        Condition: { ArnEquals: { 'aws:PrincipalArn': m.authorBridgeRoleArn } } }] : []),
    ]);
    const inactiveTrust = document([{ Effect: 'Deny', Action: 'sts:AssumeRole', Principal: '*' }]);
    const policy = new iam.CfnManagedPolicy(this, 'AuthorPolicy', { managedPolicyName: `${n.protectedPrefix}AuthorPolicy`,
      policyDocument: document(sourceProjectStatements(c).map((s) => s.toStatementJson())) });
    policy.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // This platform-owned caller cannot edit its own grants.
    const role = new iam.CfnRole(this, 'Author', { roleName: n.authorRoleName,
      assumeRolePolicyDocument: c.state === 'inactive' ? inactiveTrust : authorTrust, managedPolicyArns: [policy.ref],
      tags: [{ key: 'org-forge:contract-revision', value: deliveryContractDigest(c) }] });
    role.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // An explicit administrative handoff, not a project-isolation boundary.
    // Keeping this separate prevents repository-only Author sessions from
    // silently acquiring deployment grants. Destination trust still controls
    // cross-account assumptions made through standard CDK bootstrap roles.
    const deploymentPolicy = new iam.CfnManagedPolicy(this, 'SourceDeploymentPolicy', {
      managedPolicyName: `${n.protectedPrefix}SourceDeployPolicy`,
      policyDocument: document([{ Effect: c.state === 'inactive' ? 'Deny' : 'Allow', Action: '*', Resource: '*' }]),
    });
    deploymentPolicy.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const deployment = new iam.CfnRole(this, 'SourceDeployment', {
      roleName: n.sourceDeploymentRoleName, assumeRolePolicyDocument: c.state === 'inactive' ? inactiveTrust : authorTrust,
      managedPolicyArns: [deploymentPolicy.ref], tags: [{ key: 'org-forge:contract-revision', value: deliveryContractDigest(c) }],
    });
    deployment.applyRemovalPolicy(RemovalPolicy.RETAIN);
    new CfnOutput(this, 'OrgForgeSourceDeploymentRoleArn', { value: deployment.attrArn });
  }
}
