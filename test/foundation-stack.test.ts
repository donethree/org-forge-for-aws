import { App, CfnOutput } from 'aws-cdk-lib';
import { CfnAccount } from 'aws-cdk-lib/aws-organizations';
import { expect, test } from 'vitest';
import { OrgForgeFoundationStack } from '../lib/management/org-forge-foundation-stack.js';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

test.each([true, false])('optional DNS construction is enabled=%s without template generation', (enabled) => {
  const config = validateOrganizationConfig({ ...example, foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled } } });
  const stack = new OrgForgeFoundationStack(new App({ autoSynth: false }), 'Foundation', { config, infrastructureOuId: 'ou-infra' });
  const accounts = stack.node.findAll().filter((n): n is CfnAccount => n instanceof CfnAccount);
  expect(accounts).toHaveLength(enabled ? 1 : 0);
  if (enabled) {
    expect(accounts[0].parentIds).toEqual(['ou-infra']); expect(accounts[0].accountName).toBe('dns');
    expect(accounts[0].cfnOptions.deletionPolicy).toBe('Retain');
  }
  expect(stack.node.findAll().some((n) => n instanceof CfnOutput && n.node.id === 'DnsAccountId')).toBe(enabled);
});
