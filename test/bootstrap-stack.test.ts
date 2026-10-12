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
