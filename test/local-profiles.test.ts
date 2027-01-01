import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeContext } from './fixtures/native-context.js';
import { planProfiles } from '../bin/support/profile-plan.js';
import { setupProfiles } from '../bin/support/profile-setup.js';
import { parseProfileArgs } from '../bin/support/arguments.js';
import { parseAwsConfig } from '../bin/support/aws-config.js';
import { ProfileAuthenticationError } from '../bin/support/native-discovery.js';

const management = { name: 'management', values: { sso_session: 'management-sso', sso_account_id: '111111111111', sso_role_name: 'BootstrapAdministrator', region: 'us-west-2', output: 'json' } };
const session = { name: 'org-forge-debug', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } };
const initial = '# unrelated stays\n[profile personal]\nregion = eu-west-1\n[profile management]\nsso_session = management-sso\nsso_account_id = 111111111111\nsso_role_name = BootstrapAdministrator\nregion = us-west-2\noutput = json\n[sso-session management-sso]\nsso_start_url = https://example.awsapps.com/start\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n';
function fixture() {
  const f = nativeContext(true); f.config.identity.permissions.diagnostics.enabled = true;
  return { ...f, input: { config: f.config, inventory: f.context.inventory, scope: { org: true } as const, management, diagnosticsSession: session,
    async readRole(account: string, name: string) { return { name, arn: `arn:aws:iam::${account}:role/${name}` }; },
  } };
}
test('foundation setup uses conventional profiles, actual account IDs and distinct SSO sessions', async () => {
  const f = fixture(); const result = await planProfiles(f.input);
  expect(result.profiles.map((p) => p.name).sort()).toEqual(['management', 'management-debug', 'org-infra-admin', 'org-infra-debug']);
  expect(result.profiles.find((p) => p.name === 'org-infra-debug')?.values).toMatchObject({ sso_account_id: '222222222222', sso_role_name: 'OrgForgeDiagnostics', sso_session: 'org-forge-debug', region: 'us-west-2' });
  expect(result.sessions[0].values.sso_region).toBe('us-east-1');
  expect(result.profiles.find((p: any) => p.name === 'management')?.values.sso_role_name).toBe('BootstrapAdministrator');
});
test('admin planning excludes diagnostics even when diagnostics is enabled', async () => {
  const f = fixture(); const plan = await planProfiles({ ...f.input, access: 'admin' } as any);
  expect(plan.profiles.map((p) => p.name)).toEqual(['management', 'org-infra-admin']);
  expect(plan.sessions).toEqual([]);
  expect(plan.profiles[0].values).toEqual(management.values);
});
test('debug planning requires no administrator role reads and omits admin profiles', async () => {
  const f = fixture(); const plan = await planProfiles({ ...f.input, access: 'debug',
    async readRole() { throw new Error('debug must not read administrator roles'); } } as any);
  expect(plan.profiles.map((p) => p.name)).toEqual(['management-debug', 'org-infra-debug']);
  expect(plan.expected.every((p) => !p.administrative)).toBe(true);
  f.config.identity.permissions.diagnostics.enabled = false;
  await expect(planProfiles({ ...f.input, access: 'debug' } as any)).rejects.toThrow(/diagnostics.*disabled/i);
});
test('project setup has stable environment names and no unrelated profile retargeting', async () => {
  const f = fixture(); const result = await planProfiles({ ...f.input, scope: { project: 'payments' } });
  expect(result.profiles.map((p: any) => p.name).sort()).toEqual(['payments-beta-admin', 'payments-beta-debug']);
  expect(result.profiles.find((p: any) => p.name === 'payments-beta-debug')?.values).toMatchObject({ sso_account_id: '666666666666', region: 'eu-west-1' });
  f.config.identity.permissions.diagnostics.enabled = false;
  expect((await planProfiles({ ...f.input, scope: { project: 'payments' } })).profiles.map((p: any) => p.name)).toEqual(['payments-beta-admin']);
});
test('project diagnostics planning skips every administrator role', async () => {
  const f = fixture();
  const result = await planProfiles({ ...f.input, scope: { project: 'payments' }, access: 'debug',
    async readRole() { throw new Error('administrator role discovery forbidden'); } });
  expect(result.profiles.map((p) => p.name)).toEqual(['payments-beta-debug']);
  expect(result.expected).toEqual([{ name: 'payments-beta-debug', accountId: '666666666666', role: 'sso:OrgForgeDiagnostics', administrative: false }]);
});
test('missing enabled accounts, mismatched real roles and pending targets stop profile creation', async () => {
  const f = fixture(); delete f.input.inventory.accounts['project/payments/beta'].accountId;
  await expect(planProfiles({ ...f.input, scope: { project: 'payments' } })).rejects.toThrow(/ready|account/i);
  const other = fixture(); other.input.readRole = async (account, name) => ({ name, arn: `arn:aws:iam::999999999999:role/${name}` });
  await expect(planProfiles(other.input)).rejects.toThrow(/role|account/i);
});
async function setupFixture(run: (f: any) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-setup-test-')); const configFile = join(dir, 'config'); const credentialsFile = join(dir, 'credentials');
  writeFileSync(configFile, initial); writeFileSync(credentialsFile, ''); const f = fixture();
  const messages: string[] = [];
  const deps = { config: f.config, files: { configFile, credentialsFile }, write: (text: string) => messages.push(text),
    async confirm() { return true; }, async sso() {},
    async inventory() { return f.context.inventory; },
    async verify(name: string, files: any, expected: any) {
      const p = parseAwsConfig(readFileSync(files.configFile, 'utf8')).section(`profile ${name}`);
      if (expected.role.startsWith('sso:')) expect(p?.sso_account_id).toBe(expected.accountId);
      else expect(p?.role_arn).toBe(`arn:aws:iam::${expected.accountId}:role/${expected.role}`);
    }, readRole: f.input.readRole,
  };
  try { await run({ ...f, deps, configFile, messages }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
test('setup dry-run verifies candidates but does not change real config; accepted reruns are no-ops', async () => setupFixture(async (f) => {
  await setupProfiles(parseProfileArgs(['setup', '--org', '--dry-run']), f.deps);
  expect(readFileSync(f.configFile, 'utf8')).toBe(initial);
  const result = await setupProfiles(parseProfileArgs(['setup', '--org', '--yes']), f.deps);
  expect(result.changed).toBe(true);
  const installed = readFileSync(f.configFile, 'utf8');
  expect(installed.startsWith('# unrelated stays\n[profile personal]\nregion = eu-west-1\n')).toBe(true);
  expect((await setupProfiles(parseProfileArgs(['setup', '--org', '--yes']), f.deps)).changed).toBe(false);
  expect(readFileSync(f.configFile, 'utf8')).toBe(installed);
}));
test('diagnostics denial and identity confirmation cannot be bypassed with --yes', async () => setupFixture(async (f) => {
  await setupProfiles(parseProfileArgs(['setup', '--org', '--yes']), f.deps);
  const before = readFileSync(f.configFile, 'utf8');
  f.deps.verify = async (name: string) => { if (name === 'org-infra-debug') throw new Error('diagnostics access denied'); };
  await expect(setupProfiles(parseProfileArgs(['setup', '--org-debug', '--yes']), f.deps)).rejects.toThrow(/denied/);
  expect(readFileSync(f.configFile, 'utf8')).toBe(before);
  f.deps.confirm = async () => false;
  await expect(setupProfiles(parseProfileArgs(['setup', '--org-debug', '--yes']), f.deps)).rejects.toThrow(/cancel|confirm/i);
}));
test('operator project setup uses management without creating other foundation profiles', async () => setupFixture(async (f) => {
  await setupProfiles(parseProfileArgs(['setup', '--project', 'payments', '--yes']), f.deps);
  const config = parseAwsConfig(readFileSync(f.configFile, 'utf8'));
  expect(config.section('profile payments-beta-admin')).toMatchObject({ source_profile: 'management',
    role_arn: 'arn:aws:iam::666666666666:role/OrganizationAccountAccessRole' });
  expect(config.section('profile org-infra-admin')).toBeUndefined();
  expect(config.section('profile personal')).toEqual(parseAwsConfig(initial).section('profile personal'));
}));

test('project refresh adds its profiles without changing foundation or unrelated profiles', async () => setupFixture(async (f) => {
  await setupProfiles(parseProfileArgs(['setup', '--org', '--yes']), f.deps);
  await setupProfiles(parseProfileArgs(['setup', '--org-debug', '--yes']), f.deps);
  const before = parseAwsConfig(readFileSync(f.configFile, 'utf8'));
  await setupProfiles(parseProfileArgs(['setup', '--project', 'payments', '--yes']), f.deps);
  expect(parseAwsConfig(readFileSync(f.configFile, 'utf8')).section('profile payments-beta-debug')).toBeUndefined();
  await setupProfiles(parseProfileArgs(['setup', '--project-debug', 'payments', '--yes']), f.deps);
  const after = parseAwsConfig(readFileSync(f.configFile, 'utf8'));
  expect(after.section('profile payments-beta-debug')?.sso_account_id).toBe('666666666666');
  expect(after.section('profile org-infra-admin')).toEqual(before.section('profile org-infra-admin'));
  expect(after.section('profile personal')).toEqual(before.section('profile personal'));
}));

test('management setup freshly logs in only that selected session before verification', async () => setupFixture(async (f) => {
  const originalVerify = f.deps.verify; let expired = true; const logins: string[][] = [];
  f.deps.verify = async (...args: any[]) => {
    if (args[0] === 'management' && expired) throw new ProfileAuthenticationError('expired');
    return originalVerify(...args);
  };
  f.deps.sso = async (args: string[]) => { logins.push(args); expired = false; };
  await setupProfiles(parseProfileArgs(['setup', '--org', '--yes']), f.deps);
  expect(logins).toEqual([['sso', 'login', '--profile', 'management', '--region', 'us-east-1', '--use-device-code', '--no-browser']]);
}));
