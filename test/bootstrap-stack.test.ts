import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

function synth() {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', {
    config: validateOrganizationConfig(example),
    rootId: 'r-test1234',
    terminationProtection: true,
  });
  return Template.fromStack(stack);
}

test('deployment inventory readers can enumerate stacks and read native templates/resources', () => {
  const policies = Object.values(synth().findResources('AWS::IAM::Policy')) as any[];
  const statements = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
  for (const action of ['cloudformation:GetTemplate', 'cloudformation:ListStackResources']) {
    const grant = statements.find((s) => ([] as string[]).concat(s.Action).includes(action));
    expect(grant, action).toBeTruthy();
    expect(JSON.stringify(grant.Resource)).toContain('stack/OrgForge*/*');
  }
  const listing = statements.find((s) => ([] as string[]).concat(s.Action).includes('cloudformation:ListStacks'));
  expect(listing?.Resource).toBe('*');
});

test('native root output survives source-workspace replacement and records the actual deployment root', () => {
  expect(synth().toJSON().Outputs.RootId.Value).toBe('r-test1234');
});

test('creates two OUs and two serialized accounts', () => {
  const t = synth();
  t.resourceCountIs('AWS::Organizations::OrganizationalUnit', 2);
  t.resourceCountIs('AWS::Organizations::Account', 2);
  const accounts = t.findResources('AWS::Organizations::Account');
  const byName = Object.fromEntries(Object.entries(accounts).map(([id, r]) => [(r as any).Properties.AccountName, id]));
  expect(byName['org-infra']).toBeTruthy();
  expect(byName['source']).toBeTruthy();
  expect((accounts[byName['source']] as any).DependsOn).toContain(byName['org-infra']);
  expect((accounts[byName['org-infra']] as any).Properties.ParentIds).toBeTruthy();
});

test('accounts are retained', () => {
  const t = synth();
  for (const resource of Object.values(t.findResources('AWS::Organizations::Account'))) {
    expect((resource as any).DeletionPolicy).toBe('Retain');
  }
});

test('deployment role trusts management root only', () => {
  const t = synth();
  const roles = t.findResources('AWS::IAM::Role');
  const deploy = Object.values(roles).find((r) => (r as any).Properties.RoleName === 'OrgForgeDeploymentRole') as any;
  expect(deploy).toBeTruthy();
  const doc = JSON.stringify(deploy.Properties.AssumeRolePolicyDocument);
  expect(doc).toContain('AWS::AccountId');
  expect(doc).not.toContain('org-infra');
});

test('management assignments deploy through one role with reserved-SSO provisioning grants', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  expect(text).not.toContain('OrgForgeCfnExecutionRole');
  // Role statements attach as default-policy resources (AWS::IAM::Policy), not inline Policies.
  const policyDocs = Object.values(t.findResources('AWS::IAM::Policy')).map((p: any) => p.Properties.PolicyDocument);
  const allStatements = policyDocs.flatMap((d: any) => d.Statement);
  const provisioning = allStatements.find((s: any) => (s.Action as string[]).includes('iam:CreateRole'));
  expect(provisioning).toBeTruthy();
  const resources = JSON.stringify(provisioning.Resource);
  expect(resources).toContain('role/aws-reserved/sso.amazonaws.com/');
  expect(resources).toContain('role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_');
  expect(resources).toContain('AWSReservedSSO_');
  for (const action of ['iam:DeleteRole', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:ListAttachedRolePolicies', 'iam:TagRole', 'iam:UntagRole', 'iam:UpdateRole']) {
    expect(provisioning.Action).toContain(action);
  }
  const listStatement = allStatements.find((s: any) => (s.Action as string[]).includes('iam:ListRoles'));
  expect(listStatement).toBeTruthy();
  const passRole = allStatements.find((s: any) => (s.Action as string[]).includes('iam:PassRole'));
  expect(JSON.stringify(passRole.Condition)).toContain('sso.amazonaws.com');
});

test('permission sets can be updated and managed policies attached by the deploy build', () => {
  const text = JSON.stringify(synth().toJSON());
  for (const action of ['sso:UpdatePermissionSet', 'sso:AttachManagedPolicyToPermissionSet', 'sso:DetachManagedPolicyFromPermissionSet']) {
    expect(text).toContain(action);
  }
});

test('template is asset-free and under the direct-deploy limit', () => {
  const t = synth();
  const json = JSON.stringify(t.toJSON());
  expect(json).not.toContain('AssetParameters');
  expect(json).not.toContain('AWS::CDK::');
  expect(Buffer.byteLength(json, 'utf8')).toBeLessThan(51_200);
});

test('outputs expose account IDs and OU exports', () => {
  const t = synth();
  t.hasOutput('OrgInfraAccountId', {});
  t.hasOutput('SourceAccountId', {});
  const json = t.toJSON() as any;
  expect(json.Outputs['InfrastructureOuId'].Export.Name).toBe('OrgForge-InfrastructureOuId');
  expect(json.Outputs['ApplicationsOuId'].Export.Name).toBe('OrgForge-ApplicationsOuId');
});

test('deployment role is privileged and scoped', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  for (const action of [
    'organizations:DescribeOrganization',
    'organizations:ListRoots',
    'organizations:ListAccounts',
    'organizations:CreateAccount',
    'organizations:CreateOrganizationalUnit',
    'organizations:TagResource',
    'budgets:ModifyBudget',
    'organizations:DescribeCreateAccountStatus',
    'organizations:CreatePolicy',
    'organizations:DescribePolicy',
    'organizations:AttachPolicy',
    'organizations:DetachPolicy',
    'organizations:ListPolicies',
    'organizations:EnablePolicyType',
    'cloudformation:DescribeStacks',
    'cloudformation:CreateChangeSet',
    'cloudformation:DescribeChangeSet',
    'cloudformation:ExecuteChangeSet',
    'sso:ListInstances',
    'sso:CreatePermissionSet',
    'sso:CreateAccountAssignment',
    'identitystore:DescribeGroup',
    'sts:AssumeRole',
  ]) {
    expect(text, `deployment role grants ${action}`).toContain(action);
  }
  expect(text).not.toContain('OrgForgePipelineDeployRole');
});
