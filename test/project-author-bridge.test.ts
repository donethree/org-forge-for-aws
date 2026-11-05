import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ProjectAuthorBridgeStack } from '../lib/project-delivery/author-bridge-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { policyDecision, trustAllows } from './fixtures/authorization.js';
import { deliveryNames } from '../lib/project-delivery/names.js';

test.each(['beta', 'prod'])('native %s bridge admits only its intended administrator identities and its own source author/bootstrap roles', (envKey) => {
  const { contract: c } = deliveryFixture(); const member = c.members[envKey];
  const stack = new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract: c, envKey, identityCenterEnabled: true });
  expect(stack.account).toBe(member.accountId);
  const t = Template.fromStack(stack); const r: any = Object.values(t.findResources('AWS::IAM::Role'))[0];
  const admin = `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_0123456789abcdef`;
  expect(trustAllows(r.Properties.AssumeRolePolicyDocument, admin)).toBe(true);
  for (const principal of [admin.replace('OrganizationAdmin', 'EnvironmentReadOnly'), admin.replace('OrganizationAdmin', 'SandboxDeveloper'), admin.replace(member.accountId, '888888888888'), `arn:aws:iam::${member.accountId}:role/AdministratorAccess`]) {
    expect(trustAllows(r.Properties.AssumeRolePolicyDocument, principal)).toBe(false);
  }
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  const n = deliveryNames(c.installationId, c.projectKey);
  expect(policyDecision(statements, 'sts:AssumeRole', `arn:aws:iam::333333333333:role/${n.authorRoleName}`)).toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', `arn:aws:iam::333333333333:role/${n.sourceDeploymentRoleName}`)).toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', 'arn:aws:iam::333333333333:role/SomeForeignRole')).not.toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', 'arn:aws:iam::222222222222:role/SomeForeignRole')).not.toBe('allow');
  expect(r.DeletionPolicy).toBe('Retain');
});

test('sandbox, foreign environment and wrong account coordinates do not get an author bridge', () => {
  const { contract } = deliveryFixture();
  for (const envKey of ['dev', 'unknown']) expect(() => new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey, identityCenterEnabled: true })).toThrow(/beta|prod|bridge/i);
  expect(() => new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey: 'beta', identityCenterEnabled: true, env: { account: '999999999999' } })).toThrow(/account|environment/i);
});

test('identity-disabled bridge retains the exact bootstrap administrator path without admitting arbitrary member roles', () => {
  const { contract } = deliveryFixture();
  const stack = new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey: 'beta', identityCenterEnabled: false });
  const r: any = Object.values(Template.fromStack(stack).findResources('AWS::IAM::Role'))[0];
  expect(trustAllows(r.Properties.AssumeRolePolicyDocument, 'arn:aws:iam::666666666666:role/OrganizationAccountAccessRole')).toBe(true);
  expect(trustAllows(r.Properties.AssumeRolePolicyDocument, 'arn:aws:iam::666666666666:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_0123456789abcdef')).toBe(false);
});
