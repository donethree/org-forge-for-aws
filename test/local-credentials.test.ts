import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { namedCredentials } from '../bin/support/native-discovery.js';
import { STSClient as CallerSTSClient } from '@aws-sdk/client-sts';
import { profileRuntime } from '../bin/support/profile-runtime.js';
import { nativeContext } from './fixtures/native-context.js';

// Exercise the pinned SDK's real INI/SSO/token/role providers. Intercept only
// external files/tokens and service sends, so no real config, token, process or
// network access can occur. Resolve SDK internals from its declared dependency.
const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@aws-sdk/credential-providers'));
const { externalDataInterceptor: external } = sdkRequire('@smithy/core/config');
const { SSOClient } = sdkRequire('@aws-sdk/nested-clients/sso');
const { STSClient } = sdkRequire('@aws-sdk/nested-clients/sts');
const processProvider = sdkRequire('@aws-sdk/credential-provider-process');
const session = '[sso-session fixture-debug]\nsso_start_url = https://example.awsapps.com/start\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n';
const direct = '[profile management-debug]\nsso_session = fixture-debug\nsso_account_id = 111111111111\nsso_role_name = OrgForgeDiagnostics\nregion = us-west-2\n';
const roles = '[profile source-admin]\nsource_profile = management-debug\nrole_arn = arn:aws:iam::333333333333:role/OrganizationAccountAccessRole\nregion = us-west-2\n'
  + '[profile payments-source-author]\nsource_profile = source-admin\nrole_arn = arn:aws:iam::333333333333:role/FixtureAuthor\nregion = eu-west-1\n';

interface Calls { sso: unknown[]; roles: unknown[]; processes: number; failure?: Error; roleFailure?: Error }
async function withSdk(run: (files: { configFile: string; credentialsFile: string }, calls: Calls) => Promise<void>, alias = '') {
  const dir = mkdtempSync(join(tmpdir(), 'forge-sdk-files-'));
  const configFile = join(dir, 'candidate'); const credentialsFile = join(dir, 'credentials'); const original = join(dir, 'original');
  writeFileSync(configFile, direct + session + roles + alias); writeFileSync(credentialsFile, ''); writeFileSync(original, '# no candidate profiles installed\n');
  vi.stubEnv('AWS_CONFIG_FILE', original); vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentialsFile);
  const calls: Calls = { sso: [], roles: [], processes: 0 };
  external.interceptFile(original, '# no candidate profiles installed\n');
  external.interceptFile(credentialsFile, ''); external.interceptFile(configFile, direct + session + roles + alias);
  external.interceptToken('fixture-debug', { accessToken: 'FIXTURE_TOKEN', expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const sso = vi.spyOn(SSOClient.prototype, 'send').mockImplementation(async function (this: any, command: any) {
    if (calls.failure) throw calls.failure;
    calls.sso.push({ ...command.input, region: await this.config.region() });
    return { roleCredentials: { accessKeyId: 'FIXTURE_SSO', secretAccessKey: 'FIXTURE_SECRET', sessionToken: 'FIXTURE_SESSION', expiration: Date.now() + 3600_000 } };
  });
  const sts = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (this: any, command: any) {
    if (calls.roleFailure) throw calls.roleFailure;
    const parent = await this.config.credentials();
    calls.roles.push({ role: command.input.RoleArn, parent: parent.accessKeyId, region: await this.config.region() });
    return { Credentials: { AccessKeyId: `FIXTURE_ROLE_${calls.roles.length}`, SecretAccessKey: 'FIXTURE_SECRET', SessionToken: 'FIXTURE_SESSION', Expiration: new Date(Date.now() + 3600_000) } };
  });
  const process = vi.spyOn(processProvider, 'fromProcess').mockImplementation(() => async () => {
    calls.processes++; return { accessKeyId: 'FIXTURE_PROCESS', secretAccessKey: 'FIXTURE_SECRET' };
  });
  try { await run({ configFile, credentialsFile }, calls); }
  finally {
    sso.mockRestore(); sts.mockRestore(); process.mockRestore(); vi.unstubAllEnvs();
    for (const path of [original, credentialsFile, configFile]) delete external.getFileRecord()[path];
    delete external.getTokenRecord()['fixture-debug']; rmSync(dir, { recursive: true, force: true });
  }
}

test('real SSO provider resolves a new diagnostics profile from its private candidate, not the installed config', async () => withSdk(async (files, calls) => {
  const credentials = await namedCredentials('management-debug', files)();
  expect(credentials.accessKeyId).toBe('FIXTURE_SSO');
  expect(calls.sso).toEqual([{ accountId: '111111111111', roleName: 'OrgForgeDiagnostics', accessToken: 'FIXTURE_TOKEN', region: 'us-east-1' }]);
  expect(calls.processes).toBe(0);
}));

test('member account role credential failures use safe categories without printing upstream messages', async () => withSdk(async (files, calls) => {
  calls.roleFailure = Object.assign(new Error('SECRET_MEMBER_CREDENTIAL'), { name: 'AccessDeniedException' });
  const transport = vi.spyOn(CallerSTSClient.prototype, 'send').mockImplementation(async function (this: any) {
    await this.config.credentials(); throw new Error('unexpected credential success');
  });
  try {
    // The real member provider uses profile management; add its equivalent SSO
    // stanza only to this synthetic candidate. Never inspect the operator config.
    const text = readFileSync(files.configFile, 'utf8') + direct.replace('profile management-debug', 'profile management');
    writeFileSync(files.configFile, text); external.interceptFile(files.configFile, text);
    const runtime = profileRuntime(nativeContext(true).config, files);
    await expect(runtime.readRole('333333333333', 'OrganizationAccountAccessRole')).rejects.toMatchObject({ reason: 'access' });
    await expect(runtime.readRole('333333333333', 'OrganizationAccountAccessRole')).rejects.not.toThrow(/SECRET_MEMBER_CREDENTIAL/);
  } finally { transport.mockRestore(); }
}));

test('real role providers keep the candidate SSO source through every explicit role hop', async () => withSdk(async (files, calls) => {
  const credentials = await namedCredentials('payments-source-author', files)();
  expect(credentials.accessKeyId).toBe('FIXTURE_ROLE_2');
  expect(calls.roles).toEqual([
    { role: 'arn:aws:iam::333333333333:role/OrganizationAccountAccessRole', parent: 'FIXTURE_SSO', region: 'us-west-2' },
    { role: 'arn:aws:iam::333333333333:role/FixtureAuthor', parent: 'FIXTURE_ROLE_1', region: 'eu-west-1' },
  ]);
}));

test('dotted profile aliases fail before the real SDK can select competing process credentials', async () => withSdk(async (files, calls) => {
  await expect(async () => namedCredentials('management-debug', files)()).rejects.toThrow(/duplicate|alias|ambiguous/i);
  expect(calls.processes).toBe(0); expect(calls.sso).toEqual([]); expect(calls.roles).toEqual([]);
}, '[profile.management-debug]\ncredential_process = must-not-execute\n'));

test.each([
  ['ForbiddenException', 'No access SECRET_TOKEN', 'access'],
  ['UnauthorizedException', 'The token expired SECRET_TOKEN', 'session'],
  ['Error', 'ECONNRESET SECRET_TOKEN', 'provider'],
])('credential errors retain safe %s classification without exposing SDK bodies', async (name, message, reason) => withSdk(async (files, calls) => {
  calls.failure = Object.assign(new Error(message), { name });
  await expect(namedCredentials('management-debug', files)()).rejects.toMatchObject({ reason });
  await expect(namedCredentials('management-debug', files)()).rejects.not.toThrow(/SECRET_TOKEN/);
}));
