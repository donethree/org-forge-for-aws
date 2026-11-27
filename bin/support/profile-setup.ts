import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import type { InventorySnapshot } from '../../lib/inventory/types.js';
import { mergeProfiles, parseAwsConfig, assertNoCredentialOverrides, type PlannedSession } from './aws-config.js';
import { readConfigFile, withConfigTransaction, type AwsFiles } from './config-files.js';
import { ProfileAuthenticationError, validateProfileChain } from './native-discovery.js';
import { planProfiles, type ExpectedProfile, type ProfileReaders } from './profile-plan.js';
import type { ProfileArgs } from './arguments.js';
import type { ImportReceipt } from '../../lib/imports/inventory.js';

export interface ProfileSetupDeps extends ProfileReaders {
  config: OrganizationConfig; files: AwsFiles;
  confirm(message: string): Promise<boolean>;
  sso(args: string[], configFile: string): Promise<void>;
  write(message: string): void;
  inventory(profile: string, files: AwsFiles): Promise<InventorySnapshot>;
  verify(profile: string, files: AwsFiles, expected: Pick<ExpectedProfile, 'accountId' | 'role' | 'roleId'>): Promise<void>;
  readImport?(key: string, inventory: InventorySnapshot, profile: string, files: AwsFiles): Promise<ImportReceipt>;
}
export interface SetupReport { changed: boolean; profiles: string[]; dryRun: boolean }

export async function setupProfiles(args: ProfileArgs, deps: ProfileSetupDeps): Promise<SetupReport> {
  const { files, config } = deps;
  const debugOnly = args.access === 'debug';
  const imported = args.scope.imported;
  if (imported && !config.importedAccounts?.some((a) => a.key === imported)) throw new Error(`unknown or removed import ${imported}`);
  const diagnostics = args.access !== 'admin' && config.identity.permissions.diagnostics.enabled;
  if (debugOnly && !diagnostics) throw new Error(`diagnostics is disabled; enable/deploy it before setup ${args.scope.org ? '--org-debug' : imported ? '--import-debug <key>' : '--project-debug <key>'}`);
  const confirmLogin = async (name: string, session: string) => {
    const isDebug = name === 'management-debug';
    deps.write(`Profile: ${name} | SSO session: ${session}`);
    deps.write(isDebug
      ? 'Sign in as the separate diagnostics user, NOT the management administrator. That user must already have OrgForgeDiagnostics assigned in the management and selected member accounts.'
      : 'Sign in as your management administrator. For initial configuration select the management account and its authorized administrator permission set (BootstrapAdministrator or your existing selection).');
    deps.write('Open the printed device-code URL in a dedicated browser profile or a fresh private window with no existing portal/IdP login. The default browser will NOT open. Check the signed-in user before approving. Session names alone cannot prove different users; no global logout is performed.');
    if (!await deps.confirm(isDebug ? 'Confirm you will sign in as the separate diagnostics user?' : 'Confirm you will sign in as the management administrator?')) throw new Error('SSO user confirmation cancelled');
  };
  const login = async (name: string, selected: AwsFiles) => {
    const doc = parseAwsConfig(readConfigFile(selected.configFile));
    const session = doc.section(`profile ${name}`)!.sso_session;
    await confirmLogin(name, session);
    const region = doc.section(`sso-session ${session}`)!.sso_region;
    await deps.sso(['sso', 'login', '--profile', name, '--region', region, '--use-device-code', '--no-browser'], selected.configFile);
  };
  let configured = false;
  let original = readConfigFile(files.configFile);
  const existing = parseAwsConfig(original);
  const administratorSession = existing.section('profile management')?.sso_session ?? 'management-sso';
  if (existing.section('profile management-debug')?.sso_session === administratorSession ||
      existing.blocks.some((block) => block.header?.startsWith('profile ') &&
        block.values.sso_role_name === 'OrgForgeDiagnostics' && block.values.sso_session === administratorSession)) {
    throw new Error('administrator and diagnostics profiles share the same SSO session; configure distinct sessions before logging in (no automatic migration)');
  }
  if (!existing.section('profile management')) {
    if (args.scope.project || imported || debugOnly) throw new Error('run pnpm profiles setup --org first');
    if (args.dryRun) throw new Error('management SSO is not configured; run pnpm profiles setup --org interactively first');
    await confirmLogin('management', 'management-sso');
    deps.write('The AWS CLI session-name prompt is prefilled with management-sso: press Enter to keep it. Supply your actual portal URL/directory region; do not use the diagnostics user.');
    await withConfigTransaction(files, async (tx) => {
      const candidate = tx.candidate(mergeProfiles(tx.original, [{ name: 'management', values: { sso_session: 'management-sso', region: config.homeRegion, output: 'json' } }], []));
      await deps.sso(['configure', 'sso', '--profile', 'management', '--use-device-code', '--no-browser'], candidate);
      const text = readFileSync(candidate, 'utf8'); const doc = parseAwsConfig(text);
      validateProfileChain(doc, 'management');
      if (doc.section('profile management')!.sso_session !== 'management-sso') throw new Error('keep the prefilled management-sso session; no automatic session migration is performed');
      // The wizard may update its selected session, but not silently repoint an
      // existing same-named session from another installation.
      mergeProfiles(tx.original, [], [{ name: 'management-sso', values: doc.section('sso-session management-sso')! }]);
      tx.commit(text);
    });
    configured = true;
    original = readConfigFile(files.configFile);
  }
  const doc = parseAwsConfig(original); const management = doc.section('profile management')!;
  validateProfileChain(doc, 'management');
  if (!management.sso_session) throw new Error('management must be a direct SSO profile; no authentication migration is performed');
  const adminSession = doc.section(`sso-session ${management.sso_session}`)!;
  const ensureLogin = async (name: string, selected: AwsFiles, expected: { accountId: string; role: string }, fresh = false) => {
    if (fresh && !args.dryRun) await login(name, selected);
    try { await deps.verify(name, selected, expected); }
    catch (error) {
      if (!(error instanceof ProfileAuthenticationError) || error.reason !== 'session' || args.dryRun || fresh || args.scope.org) throw error;
      await login(name, selected);
      await deps.verify(name, selected, expected);
    }
  };
  const managementId = management.sso_account_id;
  if (imported && debugOnly) validateProfileChain(doc, 'management-debug');
  if (debugOnly && args.scope.org) for (const name of ['org-infra-admin', 'source-admin']) {
    if (!doc.section(`profile ${name}`)) throw new Error('run pnpm profiles setup --org before setup --org-debug');
    validateProfileChain(doc, name); // Static validation only: never authenticate admin here.
  }
  if (args.scope.project) {
    for (const name of debugOnly ? ['management-debug'] : ['source-admin', ...(diagnostics ? ['management-debug', 'org-infra-debug', 'source-debug'] : [])]) {
      if (!doc.section(`profile ${name}`)) throw new Error(`run pnpm profiles setup ${name.endsWith('-debug') ? '--org-debug' : '--org'} before project setup`);
      validateProfileChain(doc, name);
    }
  }
  const diagnosticsSession: PlannedSession = { name: doc.section('profile management-debug')?.sso_session ?? 'management-debug', values: {
    sso_start_url: adminSession.sso_start_url, sso_region: adminSession.sso_region, sso_registration_scopes: 'sso:account:access',
  } };
  if (diagnostics && diagnosticsSession.name === management.sso_session) throw new Error('diagnostics needs a distinct SSO session, not the administrator session');
  if (!debugOnly) await ensureLogin('management', files, { accountId: managementId, role: `sso:${management.sso_role_name}` }, !configured);
  let inventory = !debugOnly ? await deps.inventory('management', files) : undefined;
  return withConfigTransaction(files, async (tx) => {
    if (tx.original !== original) throw new Error('AWS configuration changed while discovering profiles; rerun setup');
    let seed = tx.original;
    if (diagnostics && !imported) seed = mergeProfiles(seed, [{ name: 'management-debug', values: { sso_session: diagnosticsSession.name,
      sso_account_id: managementId, sso_role_name: 'OrgForgeDiagnostics', region: config.homeRegion, output: 'json' } }], [diagnosticsSession]);
    const candidate = tx.candidate(seed); const selected = { ...files, configFile: candidate };
    if (diagnostics) await ensureLogin('management-debug', selected, { accountId: managementId, role: 'sso:OrgForgeDiagnostics' }, debugOnly);
    if (debugOnly) inventory = await deps.inventory('management-debug', selected);
    if (!inventory || inventory.manifest.installation.managementAccountId !== managementId) throw new Error('management SSO profile and native installation account disagree');
    const plan = await planProfiles({ config, inventory, scope: args.scope, access: args.access, management: { name: 'management', values: management }, diagnosticsSession,
       readRole: deps.readRole, readStack: deps.readStack,
       readImport: deps.readImport ? (key) => deps.readImport!(key, inventory!, debugOnly ? 'management-debug' : 'management', selected) : undefined });
    if (imported) for (const profile of plan.profiles) {
      const existingProfile = doc.section(`profile ${profile.name}`);
      if (existingProfile && !isDeepStrictEqual(Object.entries(existingProfile).sort(), Object.entries(profile.values).sort())) {
        throw new Error(`profile collision for ${profile.name}; refusing to modify an unrelated profile`);
      }
    }
    const merged = mergeProfiles(seed, plan.profiles, plan.sessions);
    assertNoCredentialOverrides(files.credentialsFile ? readConfigFile(files.credentialsFile) : '', plan.profiles.map((p) => p.name));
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
