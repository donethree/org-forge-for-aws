import { readFileSync } from 'node:fs';
import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import type { InventorySnapshot } from '../../lib/inventory/types.js';
import { mergeProfiles, parseAwsConfig, assertNoCredentialOverrides, type PlannedSession } from './aws-config.js';
import { readConfigFile, withConfigTransaction, type AwsFiles } from './config-files.js';
import { ProfileAuthenticationError, validateProfileChain } from './native-discovery.js';
import { planProfiles, type ExpectedProfile, type ProfileReaders } from './profile-plan.js';
import type { ProfileArgs } from './arguments.js';

export interface ProfileSetupDeps extends ProfileReaders {
  config: OrganizationConfig; files: AwsFiles;
  confirm(message: string): Promise<boolean>;
  sso(args: string[], configFile: string): Promise<void>;
  write(message: string): void;
  inventory(profile: string, files: AwsFiles): Promise<InventorySnapshot>;
  verify(profile: string, files: AwsFiles, expected: Pick<ExpectedProfile, 'accountId' | 'role'>): Promise<void>;
}
export interface SetupReport { changed: boolean; profiles: string[]; dryRun: boolean }

export async function setupProfiles(args: ProfileArgs, deps: ProfileSetupDeps): Promise<SetupReport> {
  const { files, config } = deps;
  let original = readConfigFile(files.configFile);
  if (!parseAwsConfig(original).section('profile management')) {
    if (args.scope.project) throw new Error('run pnpm profiles setup --org first');
    if (args.dryRun) throw new Error('management SSO is not configured; run pnpm profiles setup --org interactively first');
    if (!await deps.confirm('Configure the management administrator SSO login using your actual portal and directory region?')) throw new Error('setup cancelled');
    await withConfigTransaction(files, async (tx) => {
      const candidate = tx.candidate(tx.original);
      await deps.sso(['configure', 'sso', '--profile', 'management'], candidate);
      const configured = readFileSync(candidate, 'utf8'); validateProfileChain(parseAwsConfig(configured), 'management'); tx.commit(configured);
    });
    original = readConfigFile(files.configFile);
  }
  const doc = parseAwsConfig(original); const management = doc.section('profile management')!;
  validateProfileChain(doc, 'management');
  if (!management.sso_session) throw new Error('management must be a direct SSO profile; no authentication migration is performed');
  const adminSession = doc.section(`sso-session ${management.sso_session}`)!;
  const ensureLogin = async (name: string, selected: AwsFiles, expected: { accountId: string; role: string }) => {
    try { await deps.verify(name, selected, expected); }
    catch (error) {
      if (!(error instanceof ProfileAuthenticationError) || args.dryRun) throw error;
      if (!await deps.confirm(`Renew ${name}'s SSO login as its intended user?`)) throw new Error('SSO login cancelled');
      await deps.sso(['sso', 'login', '--profile', name, '--region', config.homeRegion], selected.configFile);
      await deps.verify(name, selected, expected);
    }
  };
  await ensureLogin('management', files, { accountId: management.sso_account_id, role: `sso:${management.sso_role_name}` });
  const inventory = await deps.inventory('management', files); const managementId = inventory.manifest.installation.managementAccountId;
  if (management.sso_account_id !== managementId) throw new Error('management SSO profile and native installation account disagree');
  const diagnostics = config.identity.permissions.diagnostics.enabled;
  if (args.scope.project) {
    for (const name of ['source-admin', ...(diagnostics ? ['management-debug', 'org-infra-debug', 'source-debug'] : [])]) {
      if (!doc.section(`profile ${name}`)) throw new Error('run pnpm profiles setup --org before project setup');
    }
  }
  const diagnosticsSession: PlannedSession = { name: doc.section('profile management-debug')?.sso_session ?? 'org-forge-debug', values: {
    sso_start_url: adminSession.sso_start_url, sso_region: adminSession.sso_region, sso_registration_scopes: 'sso:account:access',
  } };
  if (diagnostics && diagnosticsSession.name === management.sso_session) throw new Error('diagnostics needs a distinct SSO session, not the administrator session');
  if (diagnostics && !args.dryRun && !await deps.confirm('Use the separate diagnostics user for the diagnostics SSO session. Confirm you will sign in as that user (session names alone cannot prove different users).')) throw new Error('diagnostics user confirmation cancelled');
  return withConfigTransaction(files, async (tx) => {
    if (tx.original !== original) throw new Error('AWS configuration changed while discovering profiles; rerun setup');
    let seed = tx.original;
    if (diagnostics) seed = mergeProfiles(seed, [{ name: 'management-debug', values: { sso_session: diagnosticsSession.name,
      sso_account_id: managementId, sso_role_name: 'OrgForgeDiagnostics', region: config.homeRegion, output: 'json' } }], [diagnosticsSession]);
    const candidate = tx.candidate(seed); const selected = { ...files, configFile: candidate };
    if (diagnostics) await ensureLogin('management-debug', selected, { accountId: managementId, role: 'sso:OrgForgeDiagnostics' });
    const plan = await planProfiles({ config, inventory, scope: args.scope, management: { name: 'management', values: management }, diagnosticsSession,
      readRole: deps.readRole, readStack: deps.readStack });
    const merged = mergeProfiles(seed, plan.profiles, plan.sessions);
    assertNoCredentialOverrides(files.credentialsFile ? readConfigFile(files.credentialsFile) : '', [...plan.profiles.map((p) => p.name), 'management']);
    tx.candidate(merged);
    for (const expected of plan.expected) await deps.verify(expected.name, selected, expected);
    for (const note of plan.notes) deps.write(note);
    deps.write(`AWS config: ${files.configFile}`);
    for (const expected of plan.expected) {
      const region = plan.profiles.find((p) => p.name === expected.name)!.values.region;
      deps.write(`${expected.name}: ${expected.accountId} / ${expected.role} / ${region}${expected.administrative ? ' [administrative access]' : ''}`);
    }
    const changed = merged !== tx.original;
    if (!args.dryRun && changed) {
      if (!args.yes && !await deps.confirm('Install these verified profiles? Existing config will be backed up; unrelated profiles stay unchanged.')) throw new Error('profile setup cancelled');
      tx.commit(merged, { installationId: inventory.manifest.installation.installationId, profiles: plan.profiles.map((p) => p.name) });
    }
    deps.write(args.dryRun ? 'Dry run: no AWS config changes installed.' : changed ? 'Profiles installed. Reuse their SSO sessions; no shared credentials or static keys were written.' : 'Profiles already match; no changes.');
    return { changed: !args.dryRun && changed, profiles: plan.profiles.map((p) => p.name), dryRun: args.dryRun };
  });
}
