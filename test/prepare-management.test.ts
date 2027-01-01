import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';
import { prepareManagement, createManagementPreparationClients } from '../lib/bootstrap/prepare-management.js';
import { parseInstallationArgs } from '../lib/bootstrap/installation-args.js';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import type { STSClient } from '@aws-sdk/client-sts';

const organization = { id: 'o-example', managementAccountId: '111111111111', featureSet: 'ALL' };
function fixture(existing: typeof organization | null = organization) {
  let live = existing; const calls: string[] = [];
  return { calls, deps: {
    async caller() { calls.push('caller'); return '111111111111'; },
    async describe() { calls.push('describe'); return live; },
    async createAllFeatures() { calls.push('create'); live = organization; return live; },
  } };
}

test('an absent organization needs explicit creation consent before any mutation', async () => {
  const f = fixture(null);
  await expect(prepareManagement(f.deps, { allowCreateOrganization: false })).rejects.toThrow(/--create-organization/);
  expect(f.calls).toEqual(['caller', 'describe']);
});

test('explicit creation verifies ALL management ownership and a repeat is read-only', async () => {
  const f = fixture(null);
  expect(await prepareManagement(f.deps, { allowCreateOrganization: true })).toEqual({ organizationId: 'o-example', managementAccountId: '111111111111', created: true });
  expect(await prepareManagement(f.deps, { allowCreateOrganization: true })).toEqual({ organizationId: 'o-example', managementAccountId: '111111111111', created: false });
  expect(f.calls.filter((c) => c === 'create')).toHaveLength(1);
});

test.each([
  { ...organization, managementAccountId: '222222222222' }, { ...organization, managementAccountId: '' },
  { ...organization, featureSet: 'CONSOLIDATED_BILLING' }, { ...organization, id: '' },
])('an existing foreign/member/malformed/billing-only organization refuses instead of adopting workloads', async (existing) => {
  const f = fixture(existing);
  await expect(prepareManagement(f.deps, { allowCreateOrganization: true })).rejects.toThrow(/management|ALL|organization/i);
  expect(f.calls).not.toContain('create');
});

test('a denied or unknown organization read is never interpreted as permission to create one', async () => {
  const f = fixture(null);
  await expect(prepareManagement({ ...f.deps, async describe() { throw new Error('AccessDenied'); } }, { allowCreateOrganization: true })).rejects.toThrow('AccessDenied');
  expect(f.calls).not.toContain('create');
});

test('post-create identity or organization drift aborts before any stack can be deployed', async () => {
  const f = fixture(null); let callerReads = 0;
  await expect(prepareManagement({ ...f.deps, async caller() { return callerReads++ ? '222222222222' : '111111111111'; } }, { allowCreateOrganization: true })).rejects.toThrow(/caller|management/i);
});

test('a post-create describe of a different organization cannot certify its creation', async () => {
  const f = fixture(null);
  await expect(prepareManagement({ ...f.deps, async createAllFeatures() {
    await f.deps.createAllFeatures();
    return { ...organization, id: 'o-different' };
  } }, { allowCreateOrganization: true })).rejects.toThrow(/organization.*changed/i);
});

test('real SDK request shapes create ALL only on the positive not-in-use exception and read no unrelated accounts', async () => {
  const commands: { name: string; input: any }[] = []; let live = false;
  const orgs = { async send(command: any) {
    commands.push({ name: command.constructor.name, input: command.input });
    if (command.constructor.name === 'CreateOrganizationCommand') live = true;
    if (!live) throw Object.assign(new Error('not in use'), { name: 'AWSOrganizationsNotInUseException' });
    return { Organization: { Id: 'o-example', MasterAccountId: '111111111111', FeatureSet: 'ALL' } };
  } } as unknown as OrganizationsClient;
  const sts = { async send() { return { Account: '111111111111' }; } } as unknown as STSClient;
  await prepareManagement(createManagementPreparationClients({ orgs, sts }), { allowCreateOrganization: true });
  expect(commands).toEqual([{ name: 'DescribeOrganizationCommand', input: {} }, { name: 'CreateOrganizationCommand', input: { FeatureSet: 'ALL' } }, { name: 'DescribeOrganizationCommand', input: {} }]);
});

test.each(['AccessDeniedException', 'ThrottlingException', 'ServiceException'])('SDK %s is not an absent organization', async (name) => {
  const clients = createManagementPreparationClients({ orgs: { async send() { throw Object.assign(new Error(name), { name }); } } as unknown as OrganizationsClient,
    sts: { async send() { return { Account: '111111111111' }; } } as unknown as STSClient });
  await expect(prepareManagement(clients, { allowCreateOrganization: true })).rejects.toThrow(name);
});

test('installation arguments have explicit bootstrap/preflight modes and reject missing/unknown/ambiguous flags', () => {
  expect(parseInstallationArgs(['--', '--profile', 'team-sso', '--create-organization'], 'bootstrap')).toMatchObject({ profile: 'team-sso', createOrganization: true });
  expect(parseInstallationArgs(['--bootstrap'], 'preflight')).toMatchObject({ profile: 'management', bootstrap: true });
  for (const args of [['--unknown'], ['--profile'], ['--profile', '--create-organization'], ['--profile', 'one', '--profile', 'two']]) {
    expect(() => parseInstallationArgs(args, 'bootstrap')).toThrow(/argument|profile|usage|flag/i);
  }
  expect(() => parseInstallationArgs(['--create-organization'], 'preflight')).toThrow();
});

test.each(['bootstrap', 'preflight'])('%s rejects invalid CLI arguments before credential/config/service discovery', (command) => {
  try {
    execFileSync('pnpm', ['exec', 'tsx', `bin/${command}.ts`, '--profile', '--unknown'], { encoding: 'utf8', stdio: 'pipe', timeout: 15_000,
      env: { ...process.env, AWS_PROFILE: 'not-a-real-profile', AWS_EC2_METADATA_DISABLED: 'true', AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined, AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined } });
    throw new Error('invalid CLI unexpectedly succeeded');
  } catch (error) {
    const result = error as { status?: number; stderr?: string };
    expect(result.status).toBe(2); expect(result.stderr).toMatch(/usage|profile/i);
    expect(result.stderr).not.toMatch(/CredentialsProviderError|Could not load credentials/);
  }
}, 20_000);
