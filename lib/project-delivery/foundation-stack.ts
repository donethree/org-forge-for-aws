import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { canonicalContractJson, deliveryContractDigest, parseDeliveryContract } from './contract.js';
import { deliveryNames } from './names.js';
import { projectBoundaryStatements } from './permissions.js';
import { projectActorPolicies, projectExecutionPolicies } from './bootstrap-profile.js';
import type { ProjectDeliveryContract } from './types.js';

export interface ProjectFoundationStackProps extends StackProps { contract: ProjectDeliveryContract }
export class ProjectFoundationStack extends Stack {
  constructor(scope: Construct, id: string, props: ProjectFoundationStackProps) {
    const c = parseDeliveryContract(props.contract); const n = deliveryNames(c.installationId, c.projectKey);
    if (props.env?.account !== undefined && props.env.account !== c.source.accountId || props.env?.region !== undefined && props.env.region !== c.source.homeRegion ||
        props.stackName !== undefined && props.stackName !== c.source.foundationStackName) throw new Error('project foundation environment/native identity mismatch');
    const boundary = projectBoundaryStatements(c, c.state !== 'inactive');
    super(scope, id, { ...props, stackName: c.source.foundationStackName, env: { account: c.source.accountId, region: c.source.homeRegion } });
    Tags.of(this).add('org-forge:installation', c.installationId); Tags.of(this).add('org-forge:project', c.projectKey);
    this.templateOptions.metadata = { OrgForgeDeliveryFoundation: { version: 1, installationId: c.installationId, projectKey: c.projectKey,
      authorRoleName: n.authorRoleName, initializerRoleName: n.initializerRoleName, boundaryName: n.boundaryName } };
    new iam.CfnManagedPolicy(this, 'Boundary', { managedPolicyName: n.boundaryName,
      policyDocument: { Version: '2012-10-17', Statement: boundary.map((s) => s.toStatementJson()) } }).applyRemovalPolicy(RemovalPolicy.RETAIN);
    for (const [i, policy] of projectExecutionPolicies(c).entries()) {
      new iam.CfnManagedPolicy(this, `ExecutionPolicy${i + 1}`, { managedPolicyName: policy.name, policyDocument: policy.document }).applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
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
    for (const actor of ['author', 'initializer'] as const) {
      const policies = projectActorPolicies(c, actor).map((policy, i) => {
        const p = new iam.CfnManagedPolicy(this, `${actor}Policy${i + 1}`, { managedPolicyName: policy.name, policyDocument: policy.document });
        p.applyRemovalPolicy(RemovalPolicy.RETAIN); return p.ref;
      });
      const trust = actor === 'author' ? authorTrust : document([{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: 'codebuild.amazonaws.com' }, Condition: {
        StringEquals: { 'aws:SourceAccount': c.source.accountId }, ArnEquals: { 'aws:SourceArn': `arn:aws:codebuild:${c.source.homeRegion}:${c.source.accountId}:project/${n.protectedPrefix}Initialize` } } }]);
      const role = new iam.CfnRole(this, actor === 'author' ? 'Author' : 'Initializer', { roleName: actor === 'author' ? n.authorRoleName : n.initializerRoleName,
        assumeRolePolicyDocument: c.state === 'inactive' ? inactiveTrust : trust, managedPolicyArns: policies,
        tags: actor === 'author' ? [{ key: 'org-forge:contract-revision', value: deliveryContractDigest(c) }] : [] });
      // These platform-owned callers cannot edit their own grants. Generated
      // project roles and all source CFN execution roles use the separate ceiling.
      role.applyRemovalPolicy(RemovalPolicy.RETAIN);
    }
    new CfnOutput(this, 'OrgForgeDeliveryContract', { value: canonicalContractJson(c) });
    new CfnOutput(this, 'OrgForgeDeliveryContractDigest', { value: deliveryContractDigest(c) });
  }
}
