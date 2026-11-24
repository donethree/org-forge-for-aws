import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { setupProfiles, type ProfileSetupDeps } from '../bin/support/profile-setup.js';
import { parseProfileArgs } from '../bin/support/arguments.js';
import { mergeProfiles, parseAwsConfig } from '../bin/support/aws-config.js';
import { nativeContext } from './fixtures/native-context.js';
import { ProfileAuthenticationError } from '../bin/support/native-discovery.js';

const initial = '# keep original management configuration\n[profile management]\nsso_session = management-sso\nsso_account_id = 111111111111\nsso_role_name = BootstrapAdministrator\nregion = us-west-2\noutput = json\n[sso-session management-sso]\nsso_start_url = https://example.awsapps.com/start\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n';
async function fixture(run: (f: { deps: ProfileSetupDeps; file: string; events: string[]; logins: string[][]; config: ReturnType<typeof nativeContext>['config'] }) => Promise<void>, content = initial) {
  const dir = mkdtempSync(join(tmpdir(), 'forge-split-test-')); const file = join(dir, 'config'); const credentialsFile = join(dir, 'credentials');
  writeFileSync(file, content); writeFileSync(credentialsFile, '');
  const f = nativeContext(true, false); f.config.identity.permissions.diagnostics.enabled = true;
  const events: string[] = []; const logins: string[][] = [];
  const deps: ProfileSetupDeps = { config: f.config, files: { configFile: file, credentialsFile },
    write(message) { events.push(message); }, async confirm(message) { events.push(`confirm:${message}`); return true; },
    async sso(args, selected) {
      logins.push(args); events.push(`login:${args[args.indexOf('--profile') + 1]}`);
      if (args[0] === 'configure') {
        expect(parseAwsConfig(readFileSync(selected, 'utf8')).section('profile management')?.sso_session).toBe('management-sso');
        writeFileSync(selected, initial);
      }
    },
    async verify(name, files, expected) {
      events.push(`verify:${name}`);
      const p = parseAwsConfig(readFileSync(files.configFile, 'utf8')).section(`profile ${name}`)!;
      if (expected.role.startsWith('sso:')) {
        expect(p.sso_account_id).toBe(expected.accountId); expect(`sso:${p.sso_role_name}`).toBe(expected.role);
      } else expect(p.role_arn).toBe(`arn:aws:iam::${expected.accountId}:role/${expected.role}`);
    },
    async inventory(name) { events.push(`inventory:${name}`); return f.context.inventory; },
    async readRole(account, name) { events.push(`role:${account}`); return { name, arn: `arn:aws:iam::${account}:role/${name}` }; },
    async readStack() { throw new Error('no project stack reads for organization setup'); },
  };
  try { await run({ deps, file, events, logins, config: f.config }); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const admin = () => parseProfileArgs(['setup', '--org', '--yes']);
const debug = () => parseProfileArgs(['setup', '--org-debug', '--yes']);
const projectAdmin = (extra: string[] = []) => parseProfileArgs(['setup', '--project', 'payments', ...extra]);
const projectDebug = (extra: string[] = []) => parseProfileArgs(['setup', '--project-debug', 'payments', ...extra]);
const diagnosticsSeed = () => mergeProfiles(initial, [{ name: 'management-debug', values: {
  sso_session: 'custom-debug', sso_account_id: '111111111111', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2', output: 'json',
} }], [{ name: 'custom-debug', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } }]);

test.each([true, false])('project management setup needs no diagnostics with diagnostics enabled=%s', async (enabled) => fixture(async (f) => {
  await setupProfiles(admin(), f.deps);
  f.config.identity.permissions.diagnostics.enabled = enabled;
  f.events.length = 0; f.logins.length = 0;
  const result = await setupProfiles(projectAdmin(['--yes']), f.deps);
  expect(result.profiles).toEqual(['payments-beta-admin']);
  expect(f.logins).toEqual([['sso', 'login', '--profile', 'management', '--region', 'us-east-1', '--use-device-code', '--no-browser']]);
  expect(f.events).toContain('inventory:management');
  expect(f.events.some((e) => /verify:.*debug|inventory:.*debug/.test(e))).toBe(false);
  expect(parseAwsConfig(readFileSync(f.file, 'utf8')).section('profile management-debug')).toBeUndefined();
}));

test.each([true, false])('project diagnostics uses only its custom diagnostics session with delivery enabled=%s', async (delivery) => fixture(async (f) => {
  f.config.projects[0].repository = 'payments'; f.config.projects[0].delivery.enabled = delivery;
  const before = readFileSync(f.file, 'utf8');
  f.deps.readRole = async () => { throw new Error('administrator role lookup forbidden'); };
  f.deps.readStack = async () => { throw new Error('delivery administrator discovery forbidden'); };
  const verify = f.deps.verify; f.deps.verify = async (name, files, expected) => {
    if (!name.endsWith('-debug')) throw new Error('administrator authentication forbidden');
    await verify(name, files, expected);
  };
  const inventory = f.deps.inventory; f.deps.inventory = async (name, files) => {
    if (name !== 'management-debug') throw new Error('administrator inventory forbidden');
    return inventory(name, files);
  };
  const result = await setupProfiles(projectDebug(['--yes']), f.deps);
  expect(result.profiles).toEqual(['payments-beta-debug']);
  expect(f.logins).toEqual([['sso', 'login', '--profile', 'management-debug', '--region', 'us-east-1', '--use-device-code', '--no-browser']]);
  const installed = readFileSync(f.file, 'utf8'); expect(installed.startsWith(before)).toBe(true);
  const doc = parseAwsConfig(installed);
  expect(doc.section('profile payments-beta-debug')).toMatchObject({ sso_session: 'custom-debug', sso_account_id: '666666666666', sso_role_name: 'OrgForgeDiagnostics', region: 'eu-west-1' });
  expect(doc.section('profile payments-beta-admin')).toBeUndefined();
  expect(doc.section('profile payments-source-author')).toBeUndefined();
  expect(f.events).toContain('inventory:management-debug');
}, diagnosticsSeed()));

test('project diagnostics prerequisite is its foundation diagnostics profile, with no fallback or login', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps); f.logins.length = 0;
  await expect(setupProfiles(projectDebug(), f.deps)).rejects.toThrow(/setup --org-debug/);
  expect(f.logins).toEqual([]);
}));

test('project debug rejects disabled diagnostics before login and preserves the config', async () => fixture(async (f) => {
  f.config.identity.permissions.diagnostics.enabled = false; const before = readFileSync(f.file, 'utf8');
  await expect(setupProfiles(projectDebug(), f.deps)).rejects.toThrow(/diagnostics.*disabled/i);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(before);
}, diagnosticsSeed()));

test.each(['--project', '--project-debug'])('%s dry-run does not log in or install config and --yes cannot bypass confirmation', async (flag) => fixture(async (f) => {
  if (flag === '--project') await setupProfiles(admin(), f.deps);
  const before = readFileSync(f.file, 'utf8'); f.logins.length = 0;
  await setupProfiles(parseProfileArgs(['setup', flag, 'payments', '--dry-run']), f.deps);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(before);
  f.deps.confirm = async () => false;
  await expect(setupProfiles(parseProfileArgs(['setup', flag, 'payments', '--yes']), f.deps)).rejects.toThrow(/cancel|confirm/i);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(before);
}, diagnosticsSeed()));

test('wrong project diagnostics identity rolls back without administrator fallback', async () => fixture(async (f) => {
  const before = readFileSync(f.file, 'utf8');
  f.deps.verify = async () => { throw new Error('wrong diagnostics identity'); };
  await expect(setupProfiles(projectDebug(['--yes']), f.deps)).rejects.toThrow(/wrong diagnostics identity/);
  expect(f.logins).toHaveLength(1); expect(f.logins[0]).toContain('management-debug');
  expect(readFileSync(f.file, 'utf8')).toBe(before);
}, diagnosticsSeed()));

test.each(['--project', '--project-debug'])('%s does not repeatedly log in after a fresh selected-identity session failure', async (flag) => fixture(async (f) => {
  if (flag === '--project') await setupProfiles(admin(), f.deps);
  f.logins.length = 0; const before = readFileSync(f.file, 'utf8');
  f.deps.verify = async () => { throw new ProfileAuthenticationError('selected-session'); };
  await expect(setupProfiles(parseProfileArgs(['setup', flag, 'payments', '--yes']), f.deps)).rejects.toBeInstanceOf(ProfileAuthenticationError);
  expect(f.logins).toHaveLength(1);
  expect(f.logins[0][f.logins[0].indexOf('--profile') + 1]).toBe(flag === '--project' ? 'management' : 'management-debug');
  expect(readFileSync(f.file, 'utf8')).toBe(before);
}, diagnosticsSeed()));

test('project administrator refresh preserves existing diagnostics profiles without verifying their expired identity', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps); const before = readFileSync(f.file, 'utf8');
  const verify = f.deps.verify; f.deps.verify = async (name, files, expected) => {
    if (name.endsWith('-debug')) throw new Error('diagnostics session unavailable');
    await verify(name, files, expected);
  };
  await setupProfiles(projectAdmin(['--yes']), f.deps);
  expect(readFileSync(f.file, 'utf8').startsWith(before)).toBe(true);
  expect(parseAwsConfig(readFileSync(f.file, 'utf8')).section('profile management-debug')?.sso_session).toBe('custom-debug');
}, diagnosticsSeed()));

test.each(['--project', '--project-debug'])('%s rejects shared sessions before either identity login', async (flag) => fixture(async (f) => {
  const text = diagnosticsSeed().replace('sso_session = custom-debug', 'sso_session = management-sso'); writeFileSync(f.file, text);
  await expect(setupProfiles(parseProfileArgs(['setup', flag, 'payments']), f.deps)).rejects.toThrow(/distinct|shared|same.*session/i);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(text);
}));

test.each(['BootstrapAdministrator', 'OrganizationAdmin'])('admin setup preserves prerequisite %s role/session and never authenticates diagnostics', async (role) => fixture(async (f) => {
  await setupProfiles(admin(), f.deps);
  const installed = readFileSync(f.file, 'utf8');
  expect(installed.startsWith(initial.replaceAll('BootstrapAdministrator', role))).toBe(true);
  expect(f.logins).toEqual([['sso', 'login', '--profile', 'management', '--region', 'us-east-1', '--use-device-code', '--no-browser']]);
  expect(f.events.filter((e) => /verify:.*debug|inventory:.*debug/.test(e))).toEqual([]);
  expect(parseAwsConfig(installed).section('profile source-debug')).toBeUndefined();
  expect(f.events.findIndex((e) => /confirm:.*management administrator/i.test(e))).toBeLessThan(f.events.indexOf('login:management'));
}, initial.replaceAll('BootstrapAdministrator', role)));

test('debug setup uses only diagnostics credentials, preserves management and installs its independent session', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps); const before = readFileSync(f.file, 'utf8');
  f.events.length = 0; f.logins.length = 0;
  f.deps.readRole = async () => { throw new Error('debug must not assume administrator'); };
  await setupProfiles(debug(), f.deps);
  const installed = readFileSync(f.file, 'utf8'); expect(installed.startsWith(before)).toBe(true);
  expect(parseAwsConfig(installed).section('profile management-debug')?.sso_session).toBe('management-debug');
  expect(f.logins).toEqual([['sso', 'login', '--profile', 'management-debug', '--region', 'us-east-1', '--use-device-code', '--no-browser']]);
  expect(f.events).toContain('inventory:management-debug');
  expect(f.events).not.toContain('verify:management'); expect(f.events).not.toContain('inventory:management');
  expect(f.events.findIndex((e) => /confirm:.*separate diagnostics user/i.test(e))).toBeLessThan(f.events.indexOf('login:management-debug'));
  expect(f.events.join('\n')).toMatch(/private window|browser profile/i);
}));

test('disabled or uninitialized debug setup fails before any login', async () => fixture(async (f) => {
  await expect(setupProfiles(debug(), f.deps)).rejects.toThrow(/setup --org/);
  expect(f.logins).toEqual([]);
  await setupProfiles(admin(), f.deps); f.config.identity.permissions.diagnostics.enabled = false;
  f.logins.length = 0;
  await expect(setupProfiles(debug(), f.deps)).rejects.toThrow(/diagnostics.*disabled/i);
  expect(f.logins).toEqual([]);
}));

test('admin works with diagnostics disabled; existing diagnostics bytes are not retargeted', async () => fixture(async (f) => {
  f.config.identity.permissions.diagnostics.enabled = false;
  const text = mergeProfiles(initial, [{ name: 'management-debug', values: { sso_session: 'old-debug', sso_account_id: '111111111111', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2' } }],
    [{ name: 'old-debug', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } }]);
  writeFileSync(f.file, text); await setupProfiles(admin(), f.deps);
  expect(readFileSync(f.file, 'utf8').startsWith(text)).toBe(true);
}));

test('debug login denial never installs candidates, retries as admin, or runs logout', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps); const before = readFileSync(f.file, 'utf8'); f.logins.length = 0;
  f.deps.verify = async () => { throw new Error('wrong diagnostics account/role'); };
  await expect(setupProfiles(debug(), f.deps)).rejects.toThrow(/diagnostics.*role/);
  expect(readFileSync(f.file, 'utf8')).toBe(before);
  expect(f.logins).toHaveLength(1); expect(f.logins[0]).not.toContain('management'); expect(f.logins[0]).not.toContain('logout');
}));

test('identity confirmation is mandatory under --yes and dry-run never logs in', async () => fixture(async (f) => {
  await setupProfiles(parseProfileArgs(['setup', '--org', '--dry-run']), f.deps);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(initial);
  f.deps.confirm = async () => false;
  await expect(setupProfiles(admin(), f.deps)).rejects.toThrow(/cancel|confirm/i);
  expect(f.logins).toEqual([]);
}));

test('new management setup seeds the fixed session before the no-browser configure wizard', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps);
  expect(f.logins).toEqual([['configure', 'sso', '--profile', 'management', '--use-device-code', '--no-browser']]);
  expect(parseAwsConfig(readFileSync(f.file, 'utf8')).section('profile management')?.sso_session).toBe('management-sso');
}, ''));

test('existing custom session names survive both setup modes without automatic migration', async () => fixture(async (f) => {
  await setupProfiles(admin(), f.deps);
  const text = mergeProfiles(readFileSync(f.file, 'utf8'), [{ name: 'management-debug', values: { sso_session: 'existing-debug', sso_account_id: '111111111111', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2', output: 'json' } }],
    [{ name: 'existing-debug', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } }]);
  writeFileSync(f.file, text);
  await setupProfiles(debug(), f.deps);
  const doc = parseAwsConfig(readFileSync(f.file, 'utf8'));
  expect(doc.section('profile management')?.sso_session).toBe('existing-admin');
  expect(doc.section('profile management-debug')?.sso_session).toBe('existing-debug');
  expect(readFileSync(f.file, 'utf8').startsWith(text)).toBe(true);
  expect(f.events.join('\n')).toContain('SSO session: existing-debug');
}, initial.replaceAll('management-sso', 'existing-admin')));

test.each([true, false])('shared existing sessions reject administrator login even with diagnostics enabled=%s', async (enabled) => fixture(async (f) => {
  f.config.identity.permissions.diagnostics.enabled = enabled;
  const text = mergeProfiles(initial, [{ name: 'management-debug', values: { sso_session: 'management-sso', sso_account_id: '111111111111', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2' } }], []);
  writeFileSync(f.file, text);
  await expect(setupProfiles(admin(), f.deps)).rejects.toThrow(/distinct|shared|same.*session/i);
  expect(f.logins).toEqual([]); expect(f.events).toEqual([]);
  expect(readFileSync(f.file, 'utf8')).toBe(text);
}));

test('first management wizard cannot overwrite a diagnostics session with the new default name', async () => fixture(async (f) => {
  const text = mergeProfiles('', [{ name: 'management-debug', values: { sso_session: 'management-sso', sso_account_id: '111111111111', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2' } }],
    [{ name: 'management-sso', values: { sso_start_url: 'https://example.awsapps.com/start', sso_region: 'us-east-1', sso_registration_scopes: 'sso:account:access' } }]);
  writeFileSync(f.file, text);
  await expect(setupProfiles(admin(), f.deps)).rejects.toThrow(/distinct|shared|same.*session/i);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(text);
}));

test('an existing member diagnostics profile cannot share the administrator session either', async () => fixture(async (f) => {
  const text = mergeProfiles(initial, [{ name: 'org-infra-debug', values: { sso_session: 'management-sso', sso_account_id: '222222222222', sso_role_name: 'OrgForgeDiagnostics', region: 'us-west-2' } }], []);
  writeFileSync(f.file, text);
  await expect(setupProfiles(admin(), f.deps)).rejects.toThrow(/distinct|shared|same.*session/i);
  expect(f.logins).toEqual([]); expect(readFileSync(f.file, 'utf8')).toBe(text);
}));
