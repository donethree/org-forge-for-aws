import { App, CfnOutput } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { expect, test } from 'vitest';
import { ProjectFoundationStack } from '../lib/project-delivery/foundation-stack.js';
import { ProjectAuthorBridgeStack } from '../lib/project-delivery/author-bridge-stack.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { policyDecision, trustAllows } from './fixtures/authorization.js';
import { reconcileTargets } from '../lib/pipeline/reconcile-targets.js';
import type { CfnTemplate } from '../lib/inventory/types.js';

const deployName = 'OfDe3c6b2dc6500-SourceDeploy';
const deployArn = `arn:aws:iam::333333333333:role/${deployName}`;
function foundation(state: 'active' | 'inactive' = 'active') {
  const { contract } = deliveryFixture();
  const stack = new ProjectFoundationStack(new App({ autoSynth: false }), 'Foundation', { contract: { ...contract, state } });
  const role = stack.node.tryFindChild('SourceDeployment') as iam.CfnRole | undefined;
  const policy = stack.node.tryFindChild('SourceDeploymentPolicy') as iam.CfnManagedPolicy | undefined;
  return { contract, stack, role, policy };
}

test('source deployment identity is separate, retained, discoverable and capable of standard bootstrap', () => {
  const f = foundation();
  expect(f.role, 'source deployment role must be provisioned').toBeDefined();
  expect(f.role!.roleName).toBe(deployName);
  expect(deliveryNames(f.contract.installationId, f.contract.projectKey)).toMatchObject({ sourceDeploymentRoleName: deployName });
  expect(f.role!.cfnOptions.deletionPolicy).toBe('Retain');
  expect(f.policy!.cfnOptions.deletionPolicy).toBe('Retain');
  expect(f.policy!.managedPolicyName).toBe('OfDe3c6b2dc6500-SourceDeployPolicy');
  const output = f.stack.node.findChild('OrgForgeSourceDeploymentRoleArn') as CfnOutput;
  expect(f.stack.resolve(output.value)).toEqual({ 'Fn::GetAtt': ['SourceDeployment', 'Arn'] });
  const statements = f.stack.resolve(f.policy!.policyDocument).Statement;
  for (const [action, resource] of [
    ['cloudformation:CreateChangeSet', 'arn:aws:cloudformation:us-west-2:333333333333:stack/CDKToolkit/new'],
    ['iam:CreateRole', 'arn:aws:iam::333333333333:role/cdk-hnb659fds-deploy-role-333333333333-us-west-2'],
    ['ssm:PutParameter', 'arn:aws:ssm:us-west-2:333333333333:parameter/cdk-bootstrap/hnb659fds/version'],
    ['s3:CreateBucket', 'arn:aws:s3:::cdk-hnb659fds-assets-333333333333-us-west-2'],
    ['ecr:CreateRepository', '*'],
    ['sts:AssumeRole', 'arn:aws:iam::333333333333:role/cdk-hnb659fds-deploy-role-333333333333-us-west-2'],
  ]) expect(policyDecision(statements, action, resource)).toBe('allow');
  const author = f.stack.node.findChild('AuthorPolicy') as iam.CfnManagedPolicy;
  const authorPolicy = f.stack.resolve(author.policyDocument).Statement;
  expect(policyDecision(authorPolicy, 'cloudformation:CreateStack', '*')).not.toBe('allow');
  expect(policyDecision(authorPolicy, 'sts:AssumeRole', deployArn)).not.toBe('allow');
});

test.each([true, false])('beta/prod admin credential chain reaches SourceDeploy (Identity Center enabled=%s)', (identityCenterEnabled) => {
  const f = foundation();
  expect(f.role).toBeDefined();
  const trust = f.stack.resolve(f.role!.assumeRolePolicyDocument);
  for (const envKey of ['beta', 'prod']) {
    const member = f.contract.members[envKey];
    const stack = new ProjectAuthorBridgeStack(new App({ autoSynth: false }), 'Bridge', { contract: f.contract, envKey, identityCenterEnabled });
    const role = stack.node.findAll().find((r) => r instanceof iam.CfnRole) as iam.CfnRole;
    const bridgeTrust = stack.resolve(role.assumeRolePolicyDocument);
    expect(trustAllows(bridgeTrust, `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole`)).toBe(true);
    const sso = `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_0123456789abcdef`;
    expect(trustAllows(bridgeTrust, sso)).toBe(identityCenterEnabled);
    for (const bad of [sso.replace('OrganizationAdmin', 'EnvironmentReadOnly'), sso.replace('OrganizationAdmin', 'SandboxDeveloper')]) expect(trustAllows(bridgeTrust, bad)).toBe(false);
    const statements = stack.node.findAll().filter((r) => r instanceof iam.CfnPolicy)
      .flatMap((r) => stack.resolve((r as iam.CfnPolicy).policyDocument).Statement);
    expect(policyDecision(statements, 'sts:AssumeRole', deployArn)).toBe('allow');
    expect(policyDecision(statements, 'sts:AssumeRole', deployArn.replace('SourceDeploy', 'Unrelated'))).not.toBe('allow');
    expect(trustAllows(trust, member.authorBridgeRoleArn!)).toBe(true);
    expect(trustAllows(trust, `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole`)).toBe(false);
  }
  for (const principal of [
    deployArn.replace('SourceDeploy', 'Author'),
    'arn:aws:iam::888888888888:role/OfDe3c6b2dc6500-AuthorBridge',
    'arn:aws:iam::666666666666:role/OfD000000000000-AuthorBridge',
  ]) expect(trustAllows(trust, principal)).toBe(false);
});

test('inactive handoff denies new assumptions and current deployment sessions; reenable preserves identity', () => {
  const active = foundation(); const inactive = foundation('inactive'); const reenabled = foundation();
  expect(inactive.role).toBeDefined();
  expect(inactive.role!.roleName).toBe(active.role!.roleName);
  expect(reenabled.role!.roleName).toBe(active.role!.roleName);
  expect(trustAllows(inactive.stack.resolve(inactive.role!.assumeRolePolicyDocument), inactive.contract.members.beta.authorBridgeRoleArn!)).toBe(false);
  expect(policyDecision(inactive.stack.resolve(inactive.policy!.policyDocument).Statement, 'cloudformation:CreateStack', '*')).toBe('deny');
  expect(policyDecision(reenabled.stack.resolve(reenabled.policy!.policyDocument).Statement, 'cloudformation:CreateStack', '*')).toBe('allow');
});

test('native deactivation fences the new retained deployment role and its managed policy', () => {
  const f = foundation();
  expect(f.role).toBeDefined();
  // Read the deployed-resource inputs without running template synthesis.
  const template: CfnTemplate = f.stack.resolve({ Resources: {
    SourceDeployment: { Type: 'AWS::IAM::Role', DeletionPolicy: f.role!.cfnOptions.deletionPolicy,
      Properties: { RoleName: f.role!.roleName, AssumeRolePolicyDocument: f.role!.assumeRolePolicyDocument, ManagedPolicyArns: f.role!.managedPolicyArns } },
    SourceDeploymentPolicy: { Type: 'AWS::IAM::ManagedPolicy', DeletionPolicy: f.policy!.cfnOptions.deletionPolicy,
      Properties: { ManagedPolicyName: f.policy!.managedPolicyName, PolicyDocument: f.policy!.policyDocument } },
  } });
  const stackName = f.contract.source.foundationStackName;
  const key = `member/333333333333/us-west-2/${stackName}`;
  const target = { key, kind: 'member' as const, accountId: '333333333333', region: 'us-west-2', stackName,
    purpose: 'project-foundation' as const, projectKey: 'payments', action: 'deactivate' as const, updateOwner: 'foundation' as const };
  const manifest = { installationId: f.contract.installationId, identityWork: 'none' as const, targets: [target] };
  const dormant = reconcileTargets({ manifest, previousTemplates: { [key]: template }, freshTemplates: {} })[0].template!;
  expect(trustAllows(dormant.Resources.SourceDeployment.Properties!.AssumeRolePolicyDocument, f.contract.members.beta.authorBridgeRoleArn!)).toBe(false);
  expect(policyDecision((dormant.Resources.SourceDeploymentPolicy.Properties!.PolicyDocument as any).Statement, 'iam:CreateRole', '*')).toBe('deny');
  const revived = reconcileTargets({ manifest: { ...manifest, targets: [{ ...target, action: 'deploy' }] },
    previousTemplates: { [key]: dormant }, freshTemplates: { [key]: template } })[0].template!;
  expect(revived.Resources.SourceDeployment.Properties!.RoleName).toBe(deployName);
  expect(trustAllows(revived.Resources.SourceDeployment.Properties!.AssumeRolePolicyDocument, f.contract.members.beta.authorBridgeRoleArn!)).toBe(true);
});
