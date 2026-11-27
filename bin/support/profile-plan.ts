import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import type { InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { selectHelperAccounts as selectActiveAccounts } from './organization-model.js';
import type { ProfileScope, ProfileAccess } from './arguments.js';
import type { PlannedProfile, PlannedSession } from './aws-config.js';
import { memberEntryRoleName } from '../../lib/imports/contracts.js';
import type { ImportReceipt } from '../../lib/imports/inventory.js';

export interface ExpectedProfile { name: string; accountId: string; role: string; roleId?: string; administrative: boolean }
export interface ProfilePlan { profiles: PlannedProfile[]; sessions: PlannedSession[]; expected: ExpectedProfile[]; notes: string[] }
export interface ProfileReaders {
  readRole(accountId: string, name: string): Promise<{ name: string; arn: string; roleId?: string }>;
  readStack(accountId: string, region: string, name: string): Promise<OwnedStackSnapshot | null>;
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
    for (const key of ['org-infra', 'source', ...(config.foundation.dns.enabled ? ['dns'] : [])]) {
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
  if (!admin || !project.delivery.enabled) return result;
  const source = requireAccount('foundation/source'); const installationId = inventory.manifest.installation.installationId;
  async function ownedTarget(purpose: 'project-foundation' | 'author-bridge', account: string) {
    const matches = inventory.manifest.targets?.filter((t) => t.projectKey === project!.key && t.purpose === purpose && t.accountId === account && t.action === 'deploy') ?? [];
    const target = matches[0]; const state = target && inventory.manifest.targetStates?.[target.key];
    if (matches.length !== 1 || !target || state?.state !== 'owned' || state.template || state.previousFingerprint) throw new Error(`project ${purpose} target is not deployed/ready`);
    const stack = await input.readStack(account, target.region, target.stackName);
    if (!stack || stack.stackName !== target.stackName || !stack.stackId.startsWith(`arn:aws:cloudformation:${target.region}:${account}:stack/${target.stackName}/`) ||
        !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.status) || stack.tags['org-forge:installation'] !== installationId || stack.tags['org-forge:project'] !== project!.key) throw new Error(`project ${purpose} native ownership is unproven`);
    return stack;
  }
  const foundation = await ownedTarget('project-foundation', source.accountId);
  const metadata = foundation.template.Metadata?.OrgForgeDeliveryFoundation as Record<string, unknown> | undefined;
  if (metadata?.installationId !== installationId || metadata?.projectKey !== project.key || metadata?.version !== 3 ||
      typeof metadata.authorRoleName !== 'string' || typeof metadata.sourceDeploymentRoleName !== 'string') throw new Error('source role metadata is missing or disagrees with project ownership');
  const nativeRoles = Object.entries(foundation.template.Resources).filter(([, r]) => r.Type === 'AWS::IAM::Role').map(([id]) => foundation.physicalIds[id]);
  const author = metadata.authorRoleName; const deploy = metadata.sourceDeploymentRoleName;
  if (!nativeRoles.includes(author) || !nativeRoles.includes(deploy)) throw new Error('source role metadata differs from actual physical roles');
  const authorArn = await roleArn(source.accountId, author); const deployArn = await roleArn(source.accountId, deploy);
  if (foundation.outputs.OrgForgeSourceDeploymentRoleArn !== deployArn) throw new Error('actual source deployment role differs from deployed output');
  const sourceProfile = (name: string, upstream: string, role: string, arn: string, administrative: boolean) => add(name,
    { source_profile: upstream, role_arn: arn, region: config.homeRegion, output: 'json' }, source.accountId, role, administrative);
  sourceProfile(`${project.key}-source-author`, 'source-admin', author, authorArn, false);
  sourceProfile(`${project.key}-source-deploy`, 'source-admin', deploy, deployArn, true);
  for (const env of envs.filter((e) => ['beta', 'prod'].includes(e.key))) {
    const account = requireAccount(`project/${project.key}/${env.key}`); const stack = await ownedTarget('author-bridge', account.accountId);
    const roles = Object.entries(stack.template.Resources).filter(([, r]) => r.Type === 'AWS::IAM::Role').map(([id]) => stack.physicalIds[id]);
    if (roles.length !== 1 || !roles[0]) throw new Error('project bridge actual role identity is ambiguous');
    const bridge = `${project.key}-${env.key}-bridge`;
    add(bridge, { source_profile: `${project.key}-${env.key}-admin`, role_arn: await roleArn(account.accountId, roles[0]), region: config.homeRegion, output: 'json' }, account.accountId, roles[0], true);
    sourceProfile(`${project.key}-${env.key}-source-author`, bridge, author, authorArn, false);
    sourceProfile(`${project.key}-${env.key}-source-deploy`, bridge, deploy, deployArn, true);
  }
  return result;
}
