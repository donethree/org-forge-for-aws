import { App } from 'aws-cdk-lib';
import { CfnRole, CfnPolicy } from 'aws-cdk-lib/aws-iam';
import { expect, test } from 'vitest';
import { ProjectAuthorBridgeStack } from '../lib/project-delivery/author-bridge-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { policyDecision, trustAllows } from './fixtures/authorization.js';
import { deliveryNames } from '../lib/project-delivery/names.js';

test.each(['beta', 'prod'])('native %s bridge admits only its intended administrator identities and its own source author/bootstrap roles', (envKey) => {
  const { contract: c } = deliveryFixture(); const member = c.members[envKey];
  const stack = new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract: c, envKey, identityCenterEnabled: true });
  expect(stack.account).toBe(member.accountId);
  const role = stack.node.findAll().find((n): n is CfnRole => n instanceof CfnRole)!;
  const trust = stack.resolve(role.assumeRolePolicyDocument);
  const admin = `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_0123456789abcdef`;
  expect(trustAllows(trust, admin)).toBe(true);
  for (const principal of [admin.replace('OrganizationAdmin', 'EnvironmentReadOnly'), admin.replace('OrganizationAdmin', 'SandboxDeveloper'), admin.replace(member.accountId, '888888888888'), `arn:aws:iam::${member.accountId}:role/AdministratorAccess`]) {
    expect(trustAllows(trust, principal)).toBe(false);
  }
  const statements = stack.node.findAll().filter((n): n is CfnPolicy => n instanceof CfnPolicy).flatMap((p) => (stack.resolve(p.policyDocument) as any).Statement);
  const n = deliveryNames(c.installationId, c.projectKey);
  expect(policyDecision(statements, 'sts:AssumeRole', `arn:aws:iam::333333333333:role/${n.authorRoleName}`)).toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', `arn:aws:iam::333333333333:role/${n.sourceDeploymentRoleName}`)).toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', 'arn:aws:iam::333333333333:role/SomeForeignRole')).not.toBe('allow');
  expect(policyDecision(statements, 'sts:AssumeRole', 'arn:aws:iam::222222222222:role/SomeForeignRole')).not.toBe('allow');
  expect(role.cfnOptions.deletionPolicy).toBe('Retain');
});

test('sandbox, foreign environment and wrong account coordinates do not get an author bridge', () => {
  const { contract } = deliveryFixture();
  for (const envKey of ['dev', 'unknown']) expect(() => new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey, identityCenterEnabled: true })).toThrow(/beta|prod|bridge/i);
  expect(() => new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey: 'beta', identityCenterEnabled: true, env: { account: '999999999999' } })).toThrow(/account|environment/i);
});

test('identity-disabled bridge retains the exact bootstrap administrator path without admitting arbitrary member roles', () => {
  const { contract } = deliveryFixture();
  const stack = new ProjectAuthorBridgeStack(new App(), 'Bridge', { contract, envKey: 'beta', identityCenterEnabled: false });
  const role = stack.node.findAll().find((n): n is CfnRole => n instanceof CfnRole)!;
  expect(trustAllows(stack.resolve(role.assumeRolePolicyDocument), 'arn:aws:iam::666666666666:role/OrganizationAccountAccessRole')).toBe(true);
  expect(trustAllows(stack.resolve(role.assumeRolePolicyDocument), 'arn:aws:iam::666666666666:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_0123456789abcdef')).toBe(false);
});
