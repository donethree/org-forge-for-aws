import { expect, test, vi } from 'vitest';
import { verifyOrganization } from '../lib/pipeline/verify.js';
import type { GeneratedConfig } from '../lib/config/generate.js';

function generated(): GeneratedConfig {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-i', applications: 'ou-a' },
    accountIds: {
      orgInfra: '222222222222',
      source: '333333333333',
      dns: '444444444444',
      projects: { example: { beta: '666666666666' } },
    },
    identityCenter: { instanceArn: '', identityStoreId: '' },
  };
}

function deps(scenarios: { assumeFails?: string[]; emptyStacks?: string[] } = {}) {
  const calls: string[] = [];
  return {
    calls,
    assumeRole: vi.fn().mockImplementation(async (accountId: string) => {
      calls.push(`AssumeRole:${accountId}`);
      if (scenarios.assumeFails?.includes(accountId)) throw new Error('access denied');
    }),
    stackOutputs: vi.fn().mockImplementation(async (stackName: string) => {
      calls.push(`DescribeStacks:${stackName}`);
      if (scenarios.emptyStacks?.includes(stackName)) return {};
      return { SomeOutput: 'x' };
    }),
  };
}

const input = { generated: generated(), expectedStacks: ['OrgForgeBootstrapStack', 'OrgForgeFoundationStack'] };

test('all-green verify passes', async () => {
  const d = deps();
  const result = await verifyOrganization(d, input);
  expect(result).toEqual({ ok: true, failures: [] });
});

test('unassumable role reported per account', async () => {
  const d = deps({ assumeFails: ['444444444444'] });
  const result = await verifyOrganization(d, input);
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toContain('444444444444');
});

test('missing stack outputs reported per stack', async () => {
  const d = deps({ emptyStacks: ['OrgForgeFoundationStack'] });
  const result = await verifyOrganization(d, input);
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toContain('OrgForgeFoundationStack');
});

test('verify performs zero mutations', async () => {
  const d = deps();
  await verifyOrganization(d, input);
  expect(d.calls.filter((c) => /Create|Update|Delete|Put|Deploy/i.test(c))).toEqual([]);
});
