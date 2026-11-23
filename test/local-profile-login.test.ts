import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { expect, test, vi } from 'vitest';
import { profileRuntime } from '../bin/support/profile-runtime.js';
import { setupProfiles } from '../bin/support/profile-setup.js';
import { parseProfileArgs } from '../bin/support/arguments.js';
import { parseAwsConfig } from '../bin/support/aws-config.js';
import { nativeContext } from './fixtures/native-context.js';

const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@aws-sdk/credential-providers'));
const { SSOClient } = sdkRequire('@aws-sdk/nested-clients/sso');
const { STSClient: RoleSTSClient } = sdkRequire('@aws-sdk/nested-clients/sts');

test('separate setup modes hand on-disk SSO tokens to real SDK providers through candidate rewrites and reruns', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-login-disk-'));
  const aws = join(home, '.aws'); const cache = join(aws, 'sso/cache'); mkdirSync(cache, { recursive: true });
  const configFile = join(aws, 'config'); const credentialsFile = join(aws, 'credentials');
  writeFileSync(configFile, ''); writeFileSync(credentialsFile, '');
  vi.stubEnv('HOME', home); vi.stubEnv('AWS_CONFIG_FILE', configFile); vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentialsFile);
  const identity = new Map<string, { account: string; role: string }>();
  const temporary = (account: string, role: string) => {
    const accessKeyId = `FIXTURE_${identity.size}`; identity.set(accessKeyId, { account, role });
    return { accessKeyId, secretAccessKey: 'FIXTURE_SECRET', sessionToken: 'FIXTURE_SESSION', expiration: Date.now() + 3600_000 };
  };
  const sso = vi.spyOn(SSOClient.prototype, 'send').mockImplementation(async (command: any) => ({ roleCredentials:
    temporary(command.input.accountId, `AWSReservedSSO_${command.input.roleName}_1234567890abcdef`) }));
  const role = vi.spyOn(RoleSTSClient.prototype, 'send').mockImplementation(async function (this: any, command: any) {
    await this.config.credentials();
    const [, account, name] = /^arn:aws:iam::(\d{12}):role\/(.+)$/.exec(command.input.RoleArn)!;
    const creds = temporary(account, name);
    return { Credentials: { AccessKeyId: creds.accessKeyId, SecretAccessKey: creds.secretAccessKey, SessionToken: creds.sessionToken, Expiration: new Date(creds.expiration) } };
  });
  const sts = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async function (this: any) {
    const creds = await this.config.credentials(); const caller = identity.get(creds.accessKeyId)!;
    return { Account: caller.account, Arn: `arn:aws:sts::${caller.account}:assumed-role/${caller.role}/fixture` };
  });
  const f = nativeContext(true, false); f.config.identity.permissions.diagnostics.enabled = true;
  const reads: string[] = [];
  const cfn = vi.spyOn(CloudFormationClient.prototype, 'send').mockImplementation(async function (this: any, command: any) {
    const creds = await this.config.credentials(); reads.push(identity.get(creds.accessKeyId)!.role);
    const stacks = f.context.inventory.stacks;
    const stack = Object.values(stacks).find((s) => s.stackName === command.input.StackName || s.stackId === command.input.StackName);
    switch (command.constructor.name) {
      case 'ListStacksCommand': return { StackSummaries: Object.values(stacks).map((s) => ({ StackName: s.stackName, StackId: s.stackId, StackStatus: s.status })) };
      case 'DescribeStacksCommand': return { Stacks: [{ StackName: stack!.stackName, StackId: stack!.stackId, StackStatus: stack!.status,
        Tags: Object.entries(stack!.tags).map(([Key, Value]) => ({ Key, Value })), Outputs: Object.entries(stack!.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
      case 'GetTemplateCommand': return { TemplateBody: JSON.stringify(stack!.template) };
      case 'ListStackResourcesCommand': return { StackResourceSummaries: Object.entries(stack!.physicalIds).map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId })) };
      default: throw new Error('unexpected CloudFormation operation');
    }
  });
  const orgs = vi.spyOn(OrganizationsClient.prototype, 'send').mockImplementation(async function (this: any, command: any) {
    const creds = await this.config.credentials(); reads.push(identity.get(creds.accessKeyId)!.role);
    if (command.constructor.name === 'DescribeOrganizationCommand') return { Organization: { Id: 'o-example', MasterAccountId: '111111111111' } };
    if (command.constructor.name === 'DescribeAccountCommand') return { Account: { State: 'ACTIVE' } };
    throw new Error('unexpected Organizations operation');
  });
  const logins: string[] = [];
  const token = (name: string, expiresAt: string) => writeFileSync(join(cache, `${createHash('sha1').update(name).digest('hex')}.json`), JSON.stringify({ accessToken: `FIXTURE_${name}`, expiresAt }));
  const deps = { ...profileRuntime(f.config, { configFile, credentialsFile }),
    async confirm() { return true; }, write() {},
    async readRole(account: string, name: string) { return { name, arn: `arn:aws:iam::${account}:role/${name}` }; },
    async sso(args: string[], selected: string) {
      expect(args).toContain('--use-device-code'); expect(args).toContain('--no-browser'); expect(args).not.toContain('logout');
      const profile = args[args.indexOf('--profile') + 1]; logins.push(profile);
      if (args[0] === 'configure') {
        expect(parseAwsConfig(readFileSync(selected, 'utf8')).section('profile management')?.sso_session).toBe('management-sso');
        writeFileSync(selected, '[profile management]\nsso_session = management-sso\nsso_account_id = 111111111111\nsso_role_name = BootstrapAdministrator\nregion = us-west-2\noutput =\n[sso-session management-sso]\nsso_start_url = https://example.awsapps.com/start/#/\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n');
      } else expect(args[args.indexOf('--region') + 1]).toBe('us-east-1');
      const name = parseAwsConfig(readFileSync(selected, 'utf8')).section(`profile ${profile}`)!.sso_session;
      // Synthetic CLI cache handoff: HOME is isolated and contains no real tokens.
      token(name, new Date(Date.now() + 3600_000).toISOString());
    },
  };
  try {
    const setup = (flag: string, dry = false) => setupProfiles(parseProfileArgs(['setup', flag, dry ? '--dry-run' : '--yes']), deps);
    expect((await setup('--org')).profiles).toEqual(['management', 'org-infra-admin', 'source-admin']);
    const adminConfig = readFileSync(configFile, 'utf8');
    reads.length = 0;
    expect((await setup('--org-debug')).profiles).toEqual(['management-debug', 'org-infra-debug', 'source-debug']);
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads)).toEqual(new Set(['AWSReservedSSO_OrgForgeDiagnostics_1234567890abcdef']));
    expect(readFileSync(configFile, 'utf8').startsWith(adminConfig)).toBe(true);
    token('management-sso', new Date(0).toISOString());
    expect((await setup('--org')).changed).toBe(false); // A fresh admin login replaces the expired synthetic token.
    expect((await setup('--org-debug')).changed).toBe(false);
    await setup('--org', true); await setup('--org-debug', true);
    expect(logins).toEqual(['management', 'management-debug', 'management', 'management-debug']);
    const installed = parseAwsConfig(readFileSync(configFile, 'utf8'));
    expect(installed.section('profile source-debug')?.sso_account_id).toBe('333333333333');
    expect(installed.section('profile management')?.sso_role_name).toBe('BootstrapAdministrator');
  } finally {
    cfn.mockRestore(); orgs.mockRestore(); sso.mockRestore(); role.mockRestore(); sts.mockRestore(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true });
  }
});
