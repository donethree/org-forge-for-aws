import { App, CfnOutput } from 'aws-cdk-lib';
import { CfnAccount, CfnOrganizationalUnit } from 'aws-cdk-lib/aws-organizations';
import { expect, test } from 'vitest';
import { OrgForgeProjectStack, envOutputKey, projectStackName } from '../lib/management/org-forge-project-stack.js';
import type { ProjectConfig } from '../lib/config/schema.js';

const project: ProjectConfig = { key: 'payments', templateVersion: '1.0', repository: false, delivery: { enabled: false, branch: 'main' }, scps: [], environments: {
  beta: { enabled: true, accountName: 'payments-beta', email: 'aws+payments-beta@example.com' },
  prod: { enabled: true, accountName: 'payments-prod', email: 'aws+payments-prod@example.com' },
} };
test.each([true, false])('project account constructors select enabled beta=%s and retain identities without rendering', (enabled) => {
  const input = structuredClone(project); input.environments.beta!.enabled = enabled;
  const stack = new OrgForgeProjectStack(new App({ autoSynth: false }), 'Payments', { project: input, applicationsOuId: 'ou-apps' });
  const accounts = stack.node.findAll().filter((n): n is CfnAccount => n instanceof CfnAccount);
  expect(accounts.map((a) => a.accountName)).toEqual(enabled ? ['payments-beta', 'payments-prod'] : ['payments-prod']);
  expect(accounts.every((a) => a.cfnOptions.deletionPolicy === 'Retain')).toBe(true);
  expect(stack.node.findAll().filter((n) => n instanceof CfnOrganizationalUnit)).toHaveLength(1);
  expect(stack.node.findAll().some((n) => n instanceof CfnOutput && n.node.id === 'BetaAccountId')).toBe(enabled);
});
test('stable project/output naming distinguishes real environment keys', () => {
  expect(projectStackName('payments')).toBe('OrgForgeProjectPaymentsStack41a03820a75e');
  expect(envOutputKey('beta')).toBe('BetaAccountId');
  expect(envOutputKey('sandbox', 'dev-alice')).toBe('SandboxDevAliceAccountIdb396cc503cc6');
});
