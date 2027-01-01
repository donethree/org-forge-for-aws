import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import type { InventorySnapshot } from '../../lib/inventory/types.js';
import { selectHelperAccounts as selectActiveAccounts } from './organization-model.js';
import type { ProfileScope, ProfileAccess } from './arguments.js';
import type { PlannedProfile, PlannedSession } from './aws-config.js';
import { memberEntryRoleName } from '../../lib/imports/contracts.js';
import type { ImportReceipt } from '../../lib/imports/inventory.js';

export interface ExpectedProfile { name: string; accountId: string; role: string; roleId?: string; administrative: boolean }
export interface ProfilePlan { profiles: PlannedProfile[]; sessions: PlannedSession[]; expected: ExpectedProfile[]; notes: string[] }
export interface ProfileReaders {
  readRole(accountId: string, name: string): Promise<{ name: string; arn: string; roleId?: string }>;
}
export async function planProfiles(input: ProfileReaders & { config: OrganizationConfig; inventory: InventorySnapshot;
  scope: ProfileScope; access?: ProfileAccess; management: PlannedProfile; diagnosticsSession: PlannedSession;
  readImport?(key: string): Promise<ImportReceipt> }): Promise<ProfilePlan> {
  const { config, inventory, scope } = input;
  const managementId = inventory.manifest.installation.managementAccountId;
  const result: ProfilePlan = { profiles: [], sessions: [], expected: [], notes: [] };
  const admin = input.access !== 'debug';
  if (input.access === 'debug' && !config.identity.permissions.diagnostics.enabled) throw new Error(`diagnostics is disabled; enable and deploy it before ${scope.org ? '--org-debug' : '--project-debug <key>'} setup`);
  const diagnostics = input.access !== 'admin' && config.identity.permissions.diagnostics.enabled;
  if (diagnostics && input.diagnosticsSession.name === input.management.values.sso_session) throw new Error('administrator and diagnostics require distinct SSO session names');
  if (diagnostics) result.sessions.push(input.diagnosticsSession);
  else result.notes.push(input.access === 'admin' ? `Management-backed access profiles only. Run setup ${scope.org ? '--org-debug' : `--project-debug ${scope.project}`} separately for diagnostics.` : 'Diagnostics is disabled; only authorized administrator/access profiles are configured.');
  const add = (name: string, values: Record<string, string>, accountId: string, role: string, administrative = false) => {
    result.profiles.push({ name, values }); result.expected.push({ name, accountId, role, administrative });
  };
  const roleArn = async (account: string, name: string, roleId?: string) => {
    const actual = await input.readRole(account, name);
    if (actual.name !== name || actual.arn !== `arn:aws:iam::${account}:role/${name}`) throw new Error(`actual role/account mismatch for ${account}/${name}`);
    if (roleId && actual.roleId !== roleId) throw new Error('imported role ID differs from the native receipt');
    return actual.arn;
  };
  const addAdmin = async (name: string, account: string, region: string) => add(name,
    { source_profile: 'management', role_arn: await roleArn(account, 'OrganizationAccountAccessRole'), region, output: 'json' }, account, 'OrganizationAccountAccessRole', true);
  const addDebug = (name: string, account: string, region: string) => {
    if (diagnostics) add(name, { sso_session: input.diagnosticsSession.name, sso_account_id: account,
      sso_role_name: 'OrgForgeDiagnostics', region, output: 'json' }, account, 'sso:OrgForgeDiagnostics');
  };
  if (scope.imported) {
    if (!input.readImport || input.access !== 'admin' && input.access !== 'debug') throw new Error('one explicit import access mode is required');
    const r = await input.readImport(scope.imported);
    if (admin) {
      const role = memberEntryRoleName('imported');
      const roleId = r.instance?.roleId;
      if (!roleId) throw new Error('missing native imported role ID');
      add(`import-${scope.imported}-admin`, { source_profile: 'management', role_arn: await roleArn(r.accountId, role, roleId), region: config.homeRegion, output: 'json' }, r.accountId, role, true);
      result.expected[0].roleId = roleId;
      result.notes = [`Management-backed access only. Use --import-debug ${scope.imported} for diagnostics.`];
    } else addDebug(`import-${scope.imported}-debug`, r.accountId, config.homeRegion);
    return result;
  }
  const active = selectActiveAccounts(config, inventory);
  const requireAccount = (key: string) => {
    const account = active.find((a) => a.key === key);
    if (!account) throw new Error(`enabled account ${key} is not ready; wait for the complete organization pipeline including Reconcile`);
    return account;
  };
  if (scope.org) {
    if (input.management.values.sso_account_id !== managementId) throw new Error('management profile account differs from native installation');
    if (admin) add('management', { ...input.management.values }, managementId, `sso:${input.management.values.sso_role_name}`, true);
    addDebug('management-debug', managementId, config.homeRegion);
    for (const key of ['org-infra', ...(config.foundation.dns.enabled ? ['dns'] : [])]) {
      const account = requireAccount(`foundation/${key}`);
      if (admin) await addAdmin(`${key}-admin`, account.accountId, config.homeRegion);
      addDebug(`${key}-debug`, account.accountId, config.homeRegion);
    }
    return result;
  }
  const project = config.projects.find((p) => p.key === scope.project);
  if (!project) throw new Error(`unknown project ${scope.project}`);
  const envs = [
    ...(project.environments.beta?.enabled ? [{ key: 'beta', config: project.environments.beta }] : []),
    ...(project.environments.prod?.enabled ? [{ key: 'prod', config: project.environments.prod }] : []),
    ...(project.environments.sandbox ?? []).filter((s) => s.enabled).map((s) => ({ key: s.name, config: s })),
  ];
  for (const env of envs) {
    const account = requireAccount(`project/${project.key}/${env.key}`); const region = env.config.deployRegions?.[0] ?? config.homeRegion;
    if (admin) await addAdmin(`${project.key}-${env.key}-admin`, account.accountId, region);
    addDebug(`${project.key}-${env.key}-debug`, account.accountId, region);
  }
  return result;
}
