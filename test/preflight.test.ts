import { expect, test } from 'vitest';
import {
  DescribeOrganizationCommand,
  ListDelegatedAdministratorsCommand,
  ListRootsCommand,
} from '@aws-sdk/client-organizations';
import { ListInstancesCommand } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { createPreflightClients, identityWorkFromInventory, reportPreflightMessages, runPreflight, type PreflightClients } from '../lib/bootstrap/preflight.js';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { inventorySnapshots } from './fixtures/inventory.js';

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
  policyTypes: { Type?: string; Status?: string }[];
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
        return { FeatureSet: featureSet, ManagementAccountId: '111111111111' };
      },
      async listRoots() {
        calls.push('ListRoots');
        return { RootId: rootId, PolicyTypes: overrides.policyTypes ?? [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] };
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

test('first-install delegation is informational rather than a repair warning', async () => {
  const { clients } = fakes({ delegated: [] });
  const result = await runPreflight(example, clients, { generated: undefined, mode: 'bootstrap' });
  expect(result.ok).toBe(true);
  expect(result.warnings).toEqual([]);
  expect(result.info).toEqual(['Bootstrap will configure Identity Center delegated administration after setting up the org-infra account.']);
});

test('bootstrap describes registration as the next step after org-infra discovery', async () => {
  const { clients } = fakes({ delegated: [] });
  const result = await runPreflight(example, clients, { generated: validGenerated(), mode: 'bootstrap' });
  expect(result.ok).toBe(true);
  expect(result.warnings).toEqual([]);
  expect(result.info).toEqual(['Bootstrap will register org-infra (222222222222) as the Identity Center delegated administrator.']);
});

test('preflight output reports bootstrap setup on stdout with an info prefix', async () => {
  const { clients } = fakes({ delegated: [] });
  const result = await runPreflight(example, clients, { mode: 'bootstrap' });
  const stdout: string[] = []; const stderr: string[] = [];
  reportPreflightMessages(result, {
    log: (message: string) => { stdout.push(message); },
    warn: (message: string) => { stderr.push(message); },
    error: (message: string) => { stderr.push(message); },
  });
  expect(stdout).toEqual(['info: Bootstrap will configure Identity Center delegated administration after setting up the org-infra account.']);
  expect(stdout.join(' ')).not.toMatch(/repair|warning/i);
  expect(stderr).toEqual([]);
});

test('preflight output preserves real warning and failure severity without requiring info', async () => {
  const stdout: string[] = []; const stderr: string[] = [];
  reportPreflightMessages({ warnings: ['Review the project email domain'], failures: ['Delegated administrator belongs to another account'] }, {
    log: (message: string) => { stdout.push(message); },
    warn: (message: string) => { stderr.push(message); },
    error: (message: string) => { stderr.push(message); },
  });
  expect(stdout).toEqual([]);
  expect(stderr).toEqual(['warning: Review the project email domain', 'failure: Delegated administrator belongs to another account']);
});

test('identityWork none performs no identity or delegation reads', async () => {
  const { clients, calls } = fakes();
  const disabled = { ...example, identity: { ...example.identity, enabled: false } };
  expect((await runPreflight(disabled, clients, { identityWork: 'none' })).ok).toBe(true);
  expect(calls).not.toContain('ListInstances');
  expect(calls).not.toContain('ListDelegatedAdministrators');
});

test('disabled identity with cleanup work still requires the correct delegate in steady state', async () => {
  const { clients, calls } = fakes({ delegated: [] });
  const disabled = { ...example, identity: { ...example.identity, enabled: false } };
  const result = await runPreflight(disabled, clients, { generated: validGenerated(), identityWork: 'cleanup' });
  expect(result.ok).toBe(false);
  expect(calls).toContain('ListInstances');
  expect(calls).toContain('ListDelegatedAdministrators');
});

test('foreign SSO delegation fails even if expected org-infra is also listed', async () => {
  const { clients } = fakes({ delegated: ['222222222222', '999999999999'] });
  expect((await runPreflight(example, clients, { generated: validGenerated(), mode: 'bootstrap' })).ok).toBe(false);
});

test('identity work derives cleanup from native history, never from stale generated identity strings', () => {
  const config = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false } });
  const { manifest, snapshots } = inventorySnapshots();
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), accounts: parseInventoryManifest(manifest).accounts, stacks: snapshots };
  expect(identityWorkFromInventory(config, inventory)).toBe('none');
  inventory.manifest.stacks.OrgForgeAccessOwnershipStack = { state: 'owned', accountKeys: [] };
  expect(identityWorkFromInventory(config, inventory)).toBe('cleanup');
  inventory.manifest.targets = [];
  expect(identityWorkFromInventory(config, inventory)).toBe('none');
  inventory.manifest.targets = [{ key: 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack', kind: 'management',
    accountId: '111111111111', region: 'us-west-2', stackName: 'OrgForgeAccessAssignmentsStack', action: 'delete', purpose: 'assignments', updateOwner: 'foundation' }];
  expect(identityWorkFromInventory(config, inventory)).toBe('cleanup');
  expect(identityWorkFromInventory(validateOrganizationConfig(example), inventory)).toBe('manage');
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

test('fresh disabled-identity bootstrap refuses a delegated member even when it can list roots', async () => {
  const { clients, calls } = fakes({ account: '222222222222' });
  clients.orgs.describeOrganization = async () => ({ FeatureSet: 'ALL', ManagementAccountId: '111111111111' });
  const result = await runPreflight({ ...example, identity: { ...example.identity, enabled: false } }, clients, { mode: 'bootstrap' });
  expect(result.ok).toBe(false);
  expect(result.failures.join(' ')).toMatch(/management account/);
  expect(calls).not.toContain('ListRoots');
});

test('missing identity instance fails when identity is enabled', async () => {
  const { clients } = fakes({ instances: [] });
  const result = await runPreflight(example, clients, { generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join('\n')).toMatch(/identity center/i);
});

test('initial missing Identity Center is a resumable exact-region console prerequisite, not successful readiness or auto-creation', async () => {
  const f = fakes({ instances: [], delegated: [] });
  const result = await runPreflight(example, f.clients, { mode: 'bootstrap' });
  expect(result.ok).toBe(false);
  expect(result.failures).toEqual([]);
  expect(result.pending).toEqual([expect.stringMatching(/Identity Center.*management console.*us-west-2/i)]);
  expect(f.calls.some((c) => /Create|Enable|Register/.test(c))).toBe(false);
  const ready = fakes({ delegated: [] });
  expect((await runPreflight(example, ready.clients, { mode: 'bootstrap' })).ok).toBe(true);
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
      if (command instanceof DescribeOrganizationCommand) return { Organization: { FeatureSet: 'ALL', MasterAccountId: '111111111111' } };
      if (command instanceof ListRootsCommand) return { Roots: [{ Id: 'r-ab12', PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] }] };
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
  expect(await clients.orgs.describeOrganization()).toEqual({ FeatureSet: 'ALL', ManagementAccountId: '111111111111' });
  expect(await clients.orgs.listRoots()).toEqual({ RootId: 'r-ab12', PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] });
  expect(await clients.orgs.listDelegatedAdministrators()).toEqual(['222222222222']);
  expect(await clients.sso.listInstances()).toEqual([{ InstanceArn: 'arn:x' }]);
  // three clients (sts/orgs/sso), each constructed with config.homeRegion
  expect(constructed).toEqual([
    { region: 'us-west-2', profile: 'management' },
    { region: 'us-west-2', profile: 'management' },
    { region: 'us-west-2', profile: 'management' },
  ]);
});

test.each(['absent', 'PENDING_ENABLE', 'PENDING_DISABLE', 'UNKNOWN', 'duplicate'])('ALL features does not authorize stacks while root SCP policy type is %s', async (status) => {
  const policyTypes = status === 'absent' ? [] : status === 'duplicate'
    ? [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }, { Type: 'SERVICE_CONTROL_POLICY', Status: 'PENDING_DISABLE' }]
    : [{ Type: 'SERVICE_CONTROL_POLICY', Status: status }];
  const { clients, calls } = fakes({ policyTypes });
  const result = await runPreflight(example, clients, { mode: 'bootstrap', generated: validGenerated() });
  expect(result.ok).toBe(false);
  expect(result.failures.join(' ')).toMatch(/SERVICE_CONTROL_POLICY.*r-ab12|r-ab12.*SERVICE_CONTROL_POLICY/);
  expect(result.failures.join(' ')).toMatch(/enable|enabled|wait|inspect/i);
  expect(calls.filter((call) => /Enable|Create|Attach/.test(call))).toEqual([]);
});
