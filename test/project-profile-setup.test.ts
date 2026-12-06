import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runProfiles } from '../bin/profiles.js';
import { parseAwsConfig } from '../bin/support/aws-config.js';
import { projectProfileRuntime } from '../bin/support/project-profile-runtime.js';
import type { DirectProjectProfileDeps } from '../bin/support/project-profile-setup.js';

vi.mock('../config/organization.config.js', () => { throw new Error('direct project setup must not load organization config'); });
const portalSdk = vi.hoisted(() => ({ listAccounts: vi.fn(), listAccountRoles: vi.fn(), getRoleCredentials: vi.fn() }));
vi.mock('@aws-sdk/client-sso', () => ({ SSO: class { constructor() { return portalSdk; } } }));
vi.mock('@aws-sdk/token-providers', () => ({ fromSso: () => async () => ({ token: 'local-test-token' }) }));

const binding = { version: 1, revision: 'a'.repeat(40), key: 'payments', alias: 'pay', ssoStartUrl: 'https://example.awsapps.com/start', ssoRegion: 'us-west-2',
  repository: { name: 'payments-app', deliveryBranch: 'main', accountId: '333333333333', region: 'us-west-2' },
  environments: [{ key: 'beta', accountId: '555555555555', region: 'us-east-1' }, { key: 'prod-2', accountId: '666666666666', region: 'us-west-2' }],
};
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(config = '') {
  const dir = mkdtempSync(join(tmpdir(), 'forge-project-profile-')); dirs.push(dir);
  const configFile = join(dir, 'config'); const bindingFile = join(dir, 'binding.json');
  const session = `orgforge-project-sso-${createHash('sha256').update(JSON.stringify([configFile, binding.ssoRegion, binding.ssoStartUrl])).digest('hex').slice(0, 16)}`;
  const original = config.replaceAll('SESSION_FOR_THIS_CONFIG', session);
  writeFileSync(configFile, original); writeFileSync(bindingFile, JSON.stringify(binding));
  const events: string[] = []; const output: string[] = [];
  const project: DirectProjectProfileDeps & { files: { configFile: string; credentialsFile: string } } = {
    files: { configFile, credentialsFile: join(dir, 'credentials') },
    write: (value: string) => { output.push(value); },
    confirm: async () => true,
    login: async (commands: string[], candidate: string) => {
      events.push('login');
      expect(commands).toEqual(['sso', 'login', '--sso-session', session, '--region', 'us-west-2', '--use-device-code', '--no-browser']);
      expect(parseAwsConfig(readFileSync(candidate, 'utf8')).section(`sso-session ${session}`)?.sso_start_url).toBe('https://example.awsapps.com/start');
    },
    portal: async (_candidate: string, _region: string) => ({
      async accounts(next?: string) {
        events.push(`accounts:${next ?? 'start'}`);
        return next ? { items: ['333333333333', '555555555555', '777777777777'] } : { items: [], next: 'page2' };
      },
      async roles(accountId: string, next?: string) {
        events.push(`roles:${accountId}:${next ?? 'start'}`);
        return accountId === '333333333333' ? next ? { items: ['orgforge-pay-merge', 'orgforge-other-git'] } : { items: ['orgforge-pay-git'], next: 'more' }
          : { items: ['OrgForgeNonProdAdmin', 'OrgForgeNonProdDebug', 'OrgForgeProdDebug', 'OrganizationAdmin'] };
      },
      async caller({ name, accountId, role }: { name: string; accountId: string; role: string; region: string }) {
        events.push(`caller:${name}`);
        return { Account: accountId, Arn: `arn:aws:sts::${accountId}:assumed-role/AWSReservedSSO_${role}_1234567890abcdef/test-user` };
      },
    }),
  };
  return { project, events, output, bindingFile, configFile, dir, original, session,
    run: (flag: string, key = 'payments', dryRun = false) => runProfiles(['setup', flag, key, '--binding', bindingFile, '--yes', ...(dryRun ? ['--dry-run'] : [])], { project }),
  };
}

test.each([['--project', ['of-pay-git', 'of-pay-merge', 'of-pay-beta-admin']], ['--project-debug', ['of-pay-beta-debug']]])(
  '%s runs without organization config and installs only exact assigned profile names', async (flag, expected) => {
    const f = fixture();
    await f.run(flag);
    const doc = parseAwsConfig(readFileSync(f.configFile, 'utf8'));
    expect(doc.blocks.flatMap((b) => b.header?.startsWith('profile ') ? [b.header.slice(8)] : [])).toEqual(expected);
    expect(doc.section(`profile ${expected.at(-1)}`)).toMatchObject({ sso_account_id: '555555555555', region: 'us-east-1', sso_session: f.session });
    expect(f.events.some((a) => a.includes('777777777777') || a.includes('666666666666'))).toBe(false);
    expect(f.events).toContain('accounts:page2');
    expect(f.events.includes('roles:333333333333:more')).toBe(flag === '--project');
    expect(f.output.join('\n')).not.toMatch(/other-git|OrganizationAdmin|777777777777/);
  });

test.each(['--project', '--project-debug'])(
  '%s with only unrelated portal roles preserves organization and import profiles and sessions byte for byte', async (flag) => {
    const before = '[profile management]\nsso_session = management-sso\n[sso-session management-sso]\nsso_region = us-west-2\n' +
      '[profile import-legacy-admin]\nsso_session = import-sso\n[sso-session import-sso]\nsso_region = us-west-2\n';
    const f = fixture(before); const portal = await f.project.portal('', '');
    f.project.portal = async () => ({ ...portal, roles: async () => ({ items: ['OrganizationAdmin', 'orgforge-other-git'] }) });
    await f.run(flag);
    expect(f.events.some((event) => event.startsWith('caller:'))).toBe(false);
    expect(readFileSync(f.configFile, 'utf8')).toBe(before);
    expect(f.output.join('\n')).toMatch(/not assigned/i);
    expect(readdirSync(f.dir).sort()).toEqual(['binding.json', 'config']);
  },
);

test.each([['--project', 'admin', 'OrgForgeProdAdmin'], ['--project-debug', 'debug', 'OrgForgeProdDebug']])(
  '%s installs only the matching production role from explicit prod-2 assignments', async (flag, suffix, role) => {
    const f = fixture(); const portal = await f.project.portal('', '');
    f.project.portal = async () => ({ ...portal, accounts: async () => ({ items: ['666666666666'] }),
      roles: async () => ({ items: ['OrgForgeProdAdmin', 'OrgForgeProdDebug', 'OrgForgeNonProdAdmin', 'OrgForgeNonProdDebug'] }) });
    await f.run(flag);
    const doc = parseAwsConfig(readFileSync(f.configFile, 'utf8'));
    const profiles = doc.blocks.filter((block) => block.header?.startsWith('profile '));
    expect(profiles.map((block) => block.header)).toEqual([`profile of-pay-prod-2-${suffix}`]);
    expect(profiles[0].values).toMatchObject({ sso_account_id: '666666666666', sso_role_name: role, sso_session: f.session });
  },
);

test.each(['token', 'portal', 'wrong account', 'wrong role'])('%s failure is not unassigned and saves nothing', async (failure) => {
  const f = fixture(' # original\n'); const portal = await f.project.portal('', '');
  f.project.portal = async () => {
    if (failure === 'token') throw new Error('secret-ish service message');
    return { ...portal, roles: failure === 'portal' ? async () => { throw new Error('secret-ish service message'); } : portal.roles,
      caller: async ({ name, accountId, role }) => name !== 'of-pay-beta-admin' ? portal.caller({ name, accountId, role, region: 'us-east-1' }) : {
        Account: failure === 'wrong account' ? '777777777777' : accountId,
        Arn: `arn:aws:sts::${accountId}:assumed-role/AWSReservedSSO_${failure === 'wrong role' ? 'OrganizationAdmin' : role}_1234567890abcdef/test-user`,
      },
    };
  };
  await expect(f.run('--project')).rejects.toThrow(/verification|does not match/i);
  expect(f.output.join('\n')).not.toMatch(/not assigned|secret-ish/);
  expect(readFileSync(f.configFile, 'utf8')).toBe(' # original\n');
});

test.each(['accountList', 'roleList'])('an omitted %s on a later SDK page leaves the existing config unchanged', async (field) => {
  const f = fixture('# existing config\n');
  portalSdk.getRoleCredentials.mockReset().mockResolvedValue({});
  portalSdk.listAccounts.mockReset().mockImplementation(async ({ nextToken }) => {
    if (field === 'accountList' && nextToken) return {};
    return { accountList: [{ accountId: '333333333333' }], ...(field === 'accountList' ? { nextToken: 'more-accounts' } : {}) };
  });
  portalSdk.listAccountRoles.mockReset().mockImplementation(async ({ nextToken }) => nextToken ? {} : { roleList: [], nextToken: 'more-roles' });
  f.project.portal = projectProfileRuntime(f.project.files).portal;
  await expect(f.run('--project')).rejects.toThrow(/verification/i);
  expect(portalSdk[field === 'accountList' ? 'listAccounts' : 'listAccountRoles']).toHaveBeenCalledTimes(2);
  expect(portalSdk.getRoleCredentials).not.toHaveBeenCalled();
  expect(f.output.join('\n')).not.toMatch(/not assigned/);
  expect(readFileSync(f.configFile, 'utf8')).toBe('# existing config\n');
});

test.each(['[profile of-pay-git]\nregion = us-west-2\n', '[profile unrelated]\nsso_session = SESSION_FOR_THIS_CONFIG\n',
  '[profile unrelated]\nsource_profile = of-pay-git\n',
  '[sso-session SESSION_FOR_THIS_CONFIG]\nsso_start_url = https://other.awsapps.com/start\n'])(
  'profile/session collision before login: %s', async (config) => {
    const f = fixture(config);
    await expect(f.run('--project')).rejects.toThrow(/collision|unrelated/i);
    expect(f.events).toEqual([]); expect(readFileSync(f.configFile, 'utf8')).toBe(f.original);
  });

test('different AWS config files use different reserved SSO cache identities', async () => {
  const first = fixture(); const second = fixture();
  await first.run('--project'); await second.run('--project');
  const session = (file: string) => parseAwsConfig(readFileSync(file, 'utf8')).section('profile of-pay-git')?.sso_session;
  expect(session(first.configFile)).not.toBe(session(second.configFile));
});

test('missing or mismatched bindings fail before sign-in; dry run reads the binding only', async () => {
  const f = fixture('[profile of-pay-git]\nregion = us-west-2\n');
  await expect(f.run('--project', 'other')).rejects.toThrow(/binding.*project/i);
  await f.run('--project', 'payments', true);
  expect(f.output.join('\n')).toMatch(/not verified/i);
  rmSync(f.bindingFile);
  await expect(f.run('--project')).rejects.toThrow(/binding/i);
  expect(f.events).toEqual([]);
});

test.each([['--project', 'of-pay-prod-2-admin'], ['--project-debug', 'of-pay-prod-2-debug']])(
  'actual %s CLI runs offline from an empty config without AWS CLI or organization files', (flag, candidate) => {
    const f = fixture();
    const output = execFileSync(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), resolve('bin/profiles.ts'),
      'setup', flag, 'payments', '--binding', f.bindingFile, '--dry-run'], {
      cwd: f.dir, timeout: 15_000, encoding: 'utf8', env: { HOME: f.dir, PATH: f.dir, AWS_CONFIG_FILE: f.configFile, AWS_EC2_METADATA_DISABLED: 'true' },
    });
    expect(output).toContain(candidate);
    expect(output).toMatch(/not verified/i);
    expect(readFileSync(f.configFile, 'utf8')).toBe('');
    expect(readdirSync(f.dir).sort()).toEqual(['binding.json', 'config']);
  },
);
