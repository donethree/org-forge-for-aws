import { fromSSO, fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { OrganizationsClient, DescribeOrganizationCommand, DescribeAccountCommand } from '@aws-sdk/client-organizations';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { SERVICE_REGIONS as SUPPORTED_REGIONS, parseHelperManifest, selectHelperAccounts, validateAccountResource, isInspectableStackStatus, type HelperConfig as OrganizationConfig, type HelperInventory } from './organization-model.js';
import { createStackReader, type StackReader } from './stack-reader.js';
import { assertNoCredentialOverrides, parseAwsConfig, type AwsConfigDocument } from './aws-config.js';
import { readConfigFile, type AwsFiles } from './config-files.js';

export function localAwsFiles(env: NodeJS.ProcessEnv = process.env): Required<AwsFiles> {
  return { configFile: resolve(env.AWS_CONFIG_FILE ?? join(homedir(), '.aws/config')),
    credentialsFile: resolve(env.AWS_SHARED_CREDENTIALS_FILE ?? join(homedir(), '.aws/credentials')) };
}

export function validateProfileChain(doc: AwsConfigDocument, name: string, visited = new Set<string>()): string[] {
  if (visited.has(name) || visited.size >= 8) throw new Error('cyclic/excessive profile authentication chain');
  visited.add(name);
  const p = doc.section(`profile ${name}`);
  if (!p) throw new Error(`missing profile ${name}; run pnpm profiles setup --org`);
  if (['credential_process', 'credential_source', 'web_identity_token_file', 'aws_access_key_id', 'aws_secret_access_key', 'aws_session_token'].some((key) => key in p)) throw new Error(`unsupported credential/authentication source in ${name}`);
  if (!p.region || !SUPPORTED_REGIONS.has(p.region)) throw new Error(`profile ${name} needs an explicit supported service region`);
  if (p.sso_session) {
    const session = doc.section(`sso-session ${p.sso_session}`);
    const url = session?.sso_start_url ? new URL(session.sso_start_url) : undefined;
    if (!session || !url || url.protocol !== 'https:' || url.username || url.password || !SUPPORTED_REGIONS.has(session.sso_region) ||
        session.sso_registration_scopes !== 'sso:account:access' || !/^\d{12}$/.test(p.sso_account_id ?? '') || !/^[A-Za-z0-9_+=,.@-]+$/.test(p.sso_role_name ?? '') ||
        ['role_arn', 'source_profile', 'sso_start_url', 'sso_region'].some((key) => key in p)) throw new Error(`profile ${name} must use an unambiguous modern SSO session`);
  } else if (p.role_arn && p.source_profile && /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9_+=,.@/-]+$/.test(p.role_arn)) {
    if (Object.keys(p).some((key) => key.startsWith('sso_'))) throw new Error(`mixed SSO/role authentication in ${name}`);
    validateProfileChain(doc, p.source_profile, visited);
  } else throw new Error(`profile ${name} needs a modern SSO session or an explicit verified role chain`);
  return [...visited];
}

export type AuthenticationFailure = 'session' | 'access' | 'configuration' | 'provider';
export class ProfileAuthenticationError extends Error {
  constructor(message: string, readonly reason: AuthenticationFailure = 'session') { super(message); }
}
function authenticationFailure(error: unknown): AuthenticationFailure {
  // Inspect for known categories, but never forward SDK messages/responses: they
  // can contain service details or secrets from upstream providers.
  const text = error instanceof Error ? `${error.name} ${error.message}` : '';
  if (/forbidden|access.?denied|no access|not authorized|not authorised/i.test(text)) return 'access';
  if (/expired|unauthorized|invalid.?grant|token.*(?:not found|invalid)|session.*(?:not found|invalid)/i.test(text)) return 'session';
  if (/profile.*(?:not found|missing|invalid)|sso.session.*(?:missing|not found)|conflicting sso/i.test(text)) return 'configuration';
  return 'provider';
}
export type AwsCredentialIdentityProvider = ReturnType<typeof fromSSO>;
export function safeCredentialProvider(profile: string, provider: AwsCredentialIdentityProvider): AwsCredentialIdentityProvider {
  return async () => {
    try { return await provider(); }
    catch (error) {
      if (error instanceof ProfileAuthenticationError) throw error; // Preserve the actual upstream source.
      const reason = authenticationFailure(error);
      const action = { session: 'SSO session is missing, invalid or expired; renew the intended upstream session',
        access: 'role access was denied; verify the intended browser user and assigned account/permission set',
        configuration: 'SSO profile/session configuration could not be resolved; review the selected configuration',
        provider: 'SDK credential resolution failed; check SDK/network/service availability rather than repeatedly switching users' }[reason];
      throw new ProfileAuthenticationError(`cannot authenticate profile ${profile} [${reason}]: ${action}; no fallback credentials used`, reason);
    }
  };
}
export function namedCredentials(profile: string, files: AwsFiles): AwsCredentialIdentityProvider {
  const credentialsFile = files.credentialsFile ?? localAwsFiles().credentialsFile;
  const doc = parseAwsConfig(readConfigFile(files.configFile));
  const names = validateProfileChain(doc, profile);
  assertNoCredentialOverrides(readConfigFile(credentialsFile), names);
  // The pinned fromIni drops explicit paths when delegating to SSO. Select the
  // validated SSO leaf directly and build only its declared role hops, so private
  // candidate profiles never resolve from the installed/ambient configuration.
  let provider: AwsCredentialIdentityProvider = fromSSO({ profile: names.at(-1)!,
    configFilepath: files.configFile, filepath: credentialsFile, ignoreCache: true });
  for (const name of names.slice(0, -1).reverse()) {
    const role = doc.section(`profile ${name}`)!;
    provider = fromTemporaryCredentials({ masterCredentials: provider,
      clientConfig: { profile: name, region: role.region, maxAttempts: 1 },
      params: { RoleArn: role.role_arn, RoleSessionName: role.role_session_name ?? 'org-forge-helper',
        DurationSeconds: Number.parseInt(role.duration_seconds ?? '3600', 10), ExternalId: role.external_id, SerialNumber: role.mfa_serial },
    });
  }
  return safeCredentialProvider(profile, provider);
}

export async function verifyCaller(sts: Pick<STSClient, 'send'>, expected: { accountId: string; role: string; roleId?: string }): Promise<void> {
  assertCallerIdentity(await sts.send(new GetCallerIdentityCommand({})), expected);
}

export function assertCallerIdentity(identity: { Account?: string; Arn?: string; UserId?: string }, expected: { accountId: string; role: string; roleId?: string }): void {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const role = expected.role.startsWith('sso:') ? `AWSReservedSSO_${escape(expected.role.slice(4))}_[a-f0-9]{16}` : escape(expected.role);
  const pattern = new RegExp(`^arn:aws:sts::${escape(expected.accountId)}:assumed-role/${role}/[^/]+$`);
  if (identity.Account !== expected.accountId || !identity.Arn || !pattern.test(identity.Arn)) throw new Error(`caller account/role mismatch: expected ${expected.accountId}/${expected.role}; stopped without credential fallback`);
  if (expected.roleId && identity.UserId !== `${expected.roleId}:${identity.Arn.split('/').at(-1)}`) throw new Error('imported caller role ID differs from the native receipt');
}

export interface NativeClients extends StackReader {
  caller(): Promise<{ Account?: string; Arn?: string }>;
  organization(): Promise<{ Id?: string; MasterAccountId?: string }>;
  accountState(accountId: string): Promise<string>;
}
export function nativeClients(credentials: AwsCredentialIdentityProvider, region: string): NativeClients {
  const options = { credentials, region }; const cfn = new CloudFormationClient(options);
  const sts = new STSClient(options); const orgs = new OrganizationsClient(options);
  return { ...createStackReader(cfn),
    caller: () => sts.send(new GetCallerIdentityCommand({})),
    async organization() { return (await orgs.send(new DescribeOrganizationCommand({}))).Organization ?? {}; },
    async accountState(accountId) { const out = (await orgs.send(new DescribeAccountCommand({ AccountId: accountId }))).Account; return out?.State ?? out?.Status ?? 'UNKNOWN'; },
  };
}
export async function readLocalInventory(config: OrganizationConfig, clients: NativeClients, mode: 'setup' | 'inspect'): Promise<HelperInventory> {
  const caller = await clients.caller(); const organization = await clients.organization();
  if (!caller.Account || caller.Account !== organization.MasterAccountId || !caller.Arn?.startsWith(`arn:aws:sts::${caller.Account}:assumed-role/`)) throw new Error('native discovery requires the actual management account caller');
  const root = await clients.readStack('OrgForgeBootstrapStack');
  if (!root) throw new Error('native organization inventory is not installed');
  const manifest = parseHelperManifest(root.template.Metadata?.OrgForgeInventory); const installation = manifest.installation;
  if (installation.managementAccountId !== caller.Account || installation.organizationId !== organization.Id || installation.organizationName !== config.organizationName || installation.homeRegion !== config.homeRegion) throw new Error('native installation/account/region identity mismatch');
  const validate = (stack: OwnedStackSnapshot, name: string) => {
    if (stack.stackName !== name || !stack.stackId.startsWith(`arn:aws:cloudformation:${config.homeRegion}:${caller.Account}:stack/${name}/`) || stack.tags['org-forge:installation'] !== installation.installationId) throw new Error('native stack account/region/installation ownership mismatch');
    const healthy = ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status);
    if (!(mode === 'inspect' ? isInspectableStackStatus(stack.status) : healthy)) throw new Error(`native inventory stack ${name} is ${stack.status}; inspect its deployment before setup`);
  };
  validate(root, 'OrgForgeBootstrapStack');
  const result: HelperInventory = { manifest, accounts: structuredClone(manifest.accounts), stacks: { OrgForgeBootstrapStack: root }, notices: [] };
  for (const [name, registration] of Object.entries(manifest.stacks)) {
    const installedIds = Object.values(manifest.accounts).some((a) => a.stackName === name && a.accountId);
    if (mode === 'inspect' && registration.state === 'pending' && !installedIds) {
      result.notices!.push(`${name}: pending creation excluded from installed account identity authority.`); continue;
    }
    const stack = await clients.readStack(name);
    if (!stack) { if (registration.state !== 'owned' && !installedIds) continue; throw new Error(`missing owned native stack ${name}`); }
    validate(stack, name); result.stacks[name] = stack;
  }
  for (const name of await clients.listOwnedStackNames(installation.installationId)) if (name !== 'OrgForgeBootstrapStack' && !manifest.stacks[name]) throw new Error(`unregistered native installation stack ${name}`);
  const ids = new Set([installation.managementAccountId]);
  for (const item of Object.values(result.accounts)) {
    if (mode === 'inspect' && !item.accountId) continue;
    const owner = result.stacks[item.stackName];
    if (!owner) { if (!item.accountId) continue; throw new Error('installed native account owner is missing'); }
    if (!owner.template.Resources[item.logicalId] && !item.accountId && manifest.stacks[item.stackName]?.template?.Resources[item.logicalId]) continue;
    validateAccountResource(owner.template, item.logicalId, item);
    const physical = owner.physicalIds[item.logicalId]; const output = owner.outputs[item.outputKey];
    if (!physical || !/^\d{12}$/.test(physical) || physical !== output || item.accountId && physical !== item.accountId || ids.has(physical)) throw new Error('native account physical ID/output disagrees with inventory');
    ids.add(physical); item.accountId = physical;
  }
  result.accountStates = {};
  for (const account of Object.values(result.accounts)) if (account.accountId) {
    try { result.accountStates[account.accountId] = await clients.accountState(account.accountId); }
    catch (error) {
      if (!(error instanceof Error) || error.name !== 'AccountNotFoundException') throw error;
      result.accountStates[account.accountId] = 'NOT_IN_ORGANIZATION';
    }
  }
  if (mode === 'inspect') for (const item of Object.values(result.accounts)) {
    if (item.accountId && (result.manifest.retirements?.[item.accountId] || result.accountStates[item.accountId] !== 'ACTIVE')) {
      result.notices!.push(`${item.key}: state ${result.accountStates[item.accountId]}${result.manifest.retirements?.[item.accountId] ? ', recorded retirement' : ''}; excluded from target authorization.`);
    }
  }
  selectHelperAccounts(config, result, mode);
  return result;
}
