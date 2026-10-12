import { expect, test } from 'vitest';
import { runPreflight, type PreflightClients } from '../lib/bootstrap/preflight.js';
import example from '../config/organization.config.example.js';

function validGenerated() {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-abc123def4',
    rootId: 'r-ab12',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-ab12-11111111', applications: 'ou-ab12-22222222' },
    accountIds: { orgInfra: '222222222222', source: '333333333333' },
    identityCenter: { instanceArn: 'arn:aws:sso:::instance/ssoins-abc', identityStoreId: 'd-abc' },
  };
}

function fakes(overrides: Partial<{
  account: string;
  featureSet: string;
  rootId: string;
  instances: { InstanceArn?: string }[];
}> = {}) {
  const calls: string[] = [];
  const { account = '111111111111', featureSet = 'ALL', rootId = 'r-ab12', instances = [{ InstanceArn: 'arn:x' }] } = overrides;
  const clients: PreflightClients = {
    sts: {
      async getCallerIdentity() {
        calls.push('GetCallerIdentity');
        return { Account: account };
      },
    },
    orgs: {
      async describeOrganization() {
        calls.push('DescribeOrganization');
        return { FeatureSet: featureSet };
      },
      async listRoots() {
        calls.push('ListRoots');
        return { RootId: rootId };
      },
    },
    sso: {
      async listInstances() {
        calls.push('ListInstances');
        return instances;
      },
    },
  };
  return { clients, calls };
}

test('all-good returns ok', async () => {
  const { clients } = fakes();
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(true);
  expect(result.failures).toEqual([]);
});

test('non-ALL feature set fails', async () => {
  const { clients } = fakes({ featureSet: 'CONSOLIDATED_BILLING' });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/ALL features/i);
});

test('caller mismatch fails', async () => {
  const { clients } = fakes({ account: '999999999999' });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/management account/i);
});

test('missing identity instance warns only', async () => {
  const { clients } = fakes({ instances: [] });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(true);
  expect(result.warnings.join('\n')).toMatch(/identity center/i);
});

test('performs zero mutating calls', async () => {
  const { clients, calls } = fakes();
  await runPreflight(example, clients, { generated: validGenerated() });
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.filter((c) => /Create|Update|Delete|Put|Close|Attach|Detach|Enable|Disable/i.test(c))).toEqual([]);
});

test('invalid config fails without AWS calls', async () => {
  const { clients, calls } = fakes();
  const result = await runPreflight({ organizationName: 'x' }, clients, {});
  expect(result.ok).toBe(false);
  expect(calls).toEqual([]);
});

test('node floor enforced', async () => {
  const { clients } = fakes();
  const result = await runPreflight(example, clients, { generated: validGenerated(), nodeVersion: 'v20.0.0' });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/node/i);
});
