import { expect, test } from 'vitest';
import {
  DescribeOrganizationCommand,
  ListDelegatedAdministratorsCommand,
  ListRootsCommand,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { createPreflightClients, runPreflight, type PreflightClients } from '../lib/bootstrap/preflight.js';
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
  delegated: string[];
}> = {}) {
  const calls: string[] = [];
  const { account = '111111111111', featureSet = 'ALL', rootId = 'r-ab12', instances = [{ InstanceArn: 'arn:x' }], delegated = ['222222222222'] } = overrides;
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
      async listDelegatedAdministrators() {
        calls.push('ListDelegatedAdministrators');
        return delegated;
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

test('unregistered org-infra identity delegation fails naming the register step', async () => {
  const { clients } = fakes({ delegated: [] });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/RegisterDelegatedAdministrator/);
});

test('unregistered delegation is only a warning before bootstrap records org-infra', async () => {
  const { clients } = fakes({ delegated: [] });
  const result = await runPreflight(example, clients, { generated: undefined });
  expect(result.ok).toBe(true);
  expect(result.warnings.join('\n')).toMatch(/delegated administration/i);
});

test('delegation registered to another account fails closed', async () => {
  const { clients } = fakes({ delegated: ['999999999999'] });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/999999999999/);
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

test('missing identity instance fails when identity is enabled', async () => {
  const { clients } = fakes({ instances: [] });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/identity center/i);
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

test('preflight clients pin the configured home region, never the ambient one', async () => {
  const constructed: { region: string; profile: string }[] = [];
  const sent: unknown[] = [];
  const profileFromCredentials = (config: { credentials: unknown }) => ((config.credentials as { __profile: string }).__profile ?? '');
  const fakeCtor = class {
    constructor(config: { region: string; credentials: unknown }) {
      constructed.push({ region: config.region, profile: profileFromCredentials(config) });
    }
    async send(command: unknown) {
      sent.push(command);
      if (command instanceof GetCallerIdentityCommand) return { Account: '111111111111' };
      if (command instanceof DescribeOrganizationCommand) return { Organization: { FeatureSet: 'ALL' } };
      if (command instanceof ListRootsCommand) return { Roots: [{ Id: 'r-ab12' }] };
      if (command instanceof ListDelegatedAdministratorsCommand) return { DelegatedAdministrators: [{ Id: '222222222222' }] };
      if (command instanceof ListInstancesCommand) return { Instances: [{ InstanceArn: 'arn:x' }] };
      throw new Error(`unexpected command ${String(command)}`);
    }
  } as unknown as new (config: { region: string; credentials: unknown }) => { send(command: unknown): Promise<unknown> };

  const clients = createPreflightClients({
    region: 'us-west-2',
    profile: 'management',
    constructors: { sts: fakeCtor, orgs: fakeCtor, sso: fakeCtor },
    credentials: (profile) => ({ __profile: profile }),
  });
  expect(await clients.sts.getCallerIdentity()).toEqual({ Account: '111111111111' });
  expect(await clients.orgs.describeOrganization()).toEqual({ FeatureSet: 'ALL' });
  expect(await clients.orgs.listRoots()).toEqual({ RootId: 'r-ab12' });
  expect(await clients.orgs.listDelegatedAdministrators()).toEqual(['222222222222']);
  expect(await clients.sso.listInstances()).toEqual([{ InstanceArn: 'arn:x' }]);
  // three clients (sts/orgs/sso), each constructed with config.homeRegion
  expect(constructed).toEqual([
    { region: 'us-west-2', profile: 'management' },
    { region: 'us-west-2', profile: 'management' },
    { region: 'us-west-2', profile: 'management' },
  ]);
});
