import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeProjectStack, envOutputKey, projectStackName } from '../lib/management/org-forge-project-stack.js';
import type { ProjectConfig } from '../lib/config/schema.js';

function project(overrides: Record<string, unknown> = {}): ProjectConfig {
  return {
    key: 'payments',
    repository: 'payments',
    environments: {
      beta: { accountName: 'payments-beta', enabled: true, email: 'aws+payments-beta@example.com' },
      prod: { accountName: 'payments-prod', enabled: true, email: 'aws+payments-prod@example.com' },
      sandbox: [
        { name: 'dev-alice', accountName: 'payments-dev-alice', enabled: true, email: 'aws+dev-alice@example.com' },
      ],
    },
    pipeline: { requireProductionApproval: true },
    ...overrides,
  } as ProjectConfig;
}

function synth(p: ProjectConfig) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeProjectStack(app, 'OrgForgeProjectPaymentsStack', { project: p, applicationsOuId: 'ou-apps' });
  return Template.fromStack(stack);
}

test('project OU with serialized retained env accounts and outputs', () => {
  const t = synth(project());
  t.resourceCountIs('AWS::Organizations::OrganizationalUnit', 1);
  t.resourceCountIs('AWS::Organizations::Account', 3);
  const accounts = t.findResources('AWS::Organizations::Account');
  const ids = Object.keys(accounts);
  for (const id of ids) {
    expect(accounts[id].DeletionPolicy).toBe('Retain');
    expect(accounts[id].Properties.ParentIds).toHaveLength(1);
  }
  const depends = ids.map((id) => accounts[id].DependsOn).filter(Boolean).flat();
  expect(depends).toHaveLength(2);
  t.hasOutput('BetaAccountId', {});
  t.hasOutput('ProdAccountId', {});
  t.hasOutput('SandboxDevAliceAccountId', {});
  const ous = t.findResources('AWS::Organizations::OrganizationalUnit');
  expect(JSON.stringify(ous)).toContain('Payments');
});

test('disabled env creates nothing', () => {
  const p = project();
  p.environments.beta!.enabled = false;
  const t = synth(p);
  t.resourceCountIs('AWS::Organizations::Account', 2);
  expect((t.toJSON() as any).Outputs['BetaAccountId']).toBeUndefined();
});

test('removed env keeps Retain so CFN never closes the account', () => {
  for (const p of [project(), { ...project(), environments: { prod: project().environments.prod } }]) {
    const accounts = synth(p as ProjectConfig).findResources('AWS::Organizations::Account');
    for (const r of Object.values(accounts)) {
      expect(r.DeletionPolicy).toBe('Retain');
    }
  }
});

test('naming helpers round-trip stack and output keys', () => {
  expect(projectStackName('payments')).toBe('OrgForgeProjectPaymentsStack');
  expect(projectStackName('my-app')).toBe('OrgForgeProjectMyAppStack');
  expect(envOutputKey('beta')).toBe('BetaAccountId');
  expect(envOutputKey('sandbox', 'dev-alice')).toBe('SandboxDevAliceAccountId');
});
