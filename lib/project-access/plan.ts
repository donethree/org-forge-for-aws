import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig, ProjectConfig } from '../config/schema.js';
import type { InventorySnapshot } from '../inventory/types.js';
import { nativeProjectOwner } from '../inventory/reconcile.js';
import { cloudFormationStackPartition } from '../cloudtrail/ownership.js';
import { aliasPattern, parseProjectAccessPlan, type ProjectAccessPlanV1 } from './model.cjs';
export { isProductionEnv, parseProjectAccessPlan, projectGrants, type ProjectAccessPlanV1 } from './model.cjs';

export function verifyProjectEnrollment(config: OrganizationConfig, ownedKeys: ReadonlySet<string>): void {
  for (const project of config.projects) {
    if (!ownedKeys.has(project.key) && !aliasPattern.test(project.key)) throw new Error(`new project '${project.key}' must match ${aliasPattern}`);
    if (config.identity.enabled && projectEnvironments(project).some((env) => env.enabled) && !projectAccessAlias(project)) {
      throw new Error(`project '${project.key}' requires a valid access alias`);
    }
  }
}

export function projectAccessAlias({ key, accessAlias }: ProjectConfig): string | undefined {
  return accessAlias ?? (aliasPattern.test(key) ? key : undefined);
}

export function projectEnvironments(project: ProjectConfig) {
  const { beta, prod, sandbox } = project.environments;
  return [...(beta ? [{ ...beta, key: 'beta' }] : []), ...(prod ? [{ ...prod, key: 'prod' }] : []),
    ...(sandbox ?? []).map(({ name: key, ...env }) => ({ ...env, key }))].sort((a, b) => a.key.localeCompare(b.key));
}

export function selectNewProjectAccessKeys(inventory: InventorySnapshot, declaredKeys: Iterable<string>): ReadonlySet<string> {
  const eligible = new Set<string>();
  for (const key of declaredKeys) {
    const name = nativeProjectOwner(inventory.accounts, key);
    if (!name) continue;
    const registration = inventory.manifest.stacks[name];
    const stack = inventory.stacks[name];
    const installation = inventory.manifest.installation;
    const identities = Object.values(inventory.accounts).filter((a) => a.stackName === name);
    if (!registration || registration.accountKeys.length !== identities.length || identities.some((a) =>
      a.kind !== 'project' || a.projectKey !== key || a.key !== `project/${key}/${a.envKey}` || !registration.accountKeys.includes(a.key))) {
      throw new Error(`unverified native project registration: ${key}/${name}`);
    }
    // A first topology intent is not yet owned, even if native creation
    // finished before the checkpoint. Reconcile can resume it, not grant it.
    if (registration.state === 'pending' && !stack && identities.every((a) => !a.accountId)) continue;
    if (!['owned', 'pending'].includes(registration.state) || stack?.stackName !== name ||
        stack.tags['org-forge:installation'] !== installation.installationId ||
        cloudFormationStackPartition(stack.stackId, { stackName: name, region: installation.homeRegion, accountId: installation.managementAccountId }) !== 'aws' ||
        !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status)) {
      throw new Error(`unverified native project owner: ${key}/${name}`);
    }
    for (const a of identities) {
      const recorded = inventory.manifest.accounts[a.key];
      const resource = stack.template.Resources[a.logicalId];
      if (!recorded || recorded.stackName !== name || recorded.logicalId !== a.logicalId || recorded.outputKey !== a.outputKey ||
          recorded.accountName !== a.accountName || recorded.email !== a.email || (recorded.accountId && recorded.accountId !== a.accountId) ||
          (a.accountId && (!/^\d{12}$/.test(a.accountId) || stack.outputs[a.outputKey] !== a.accountId || stack.physicalIds[a.logicalId] !== a.accountId ||
          resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.AccountName !== a.accountName || resource.Properties?.Email !== a.email))) {
        throw new Error(`unverified native project account binding: ${a.key}`);
      }
    }
    if (registration.state === 'owned') eligible.add(key);
  }
  return eligible;
}

/** Called only with the fresh projection after structural Reconcile verification. */
export function buildProjectAccessPlan({ config, generated, revision, eligibleProjectKeys }: {
  config: OrganizationConfig; generated: GeneratedConfig; revision: string; eligibleProjectKeys: ReadonlySet<string>;
}): ProjectAccessPlanV1 | null {
  if (!config.identity.enabled || !eligibleProjectKeys.size) return null;
  const candidates = config.projects.filter(({ key }) => eligibleProjectKeys.has(key))
    .sort((a, b) => a.key.localeCompare(b.key));
  if (!candidates.length) return null;
  if (config.homeRegion !== generated.homeRegion) throw new Error('project access Region disagrees with verified inventory');
  const { managementAccountId, organizationId, homeRegion, identityCenter, accountIds } = generated;
  const installationId = `org-forge:${managementAccountId}:${organizationId}`;
  const inventory = generated.inventory;
  if (inventory && (inventory.installation.installationId !== installationId || inventory.installation.homeRegion !== homeRegion ||
      inventory.installation.organizationName !== config.organizationName ||
      inventory.accounts['foundation/org-infra']?.accountId !== accountIds.orgInfra ||
      (config.foundation.dns.enabled && inventory.accounts['foundation/dns']?.accountId !== accountIds.dns))) {
    throw new Error('project access foundation account bindings disagree with verified inventory');
  }
  const projects = candidates.flatMap((project) => {
    const enabled = projectEnvironments(project).filter((env) => env.enabled);
    if (!enabled.length) return [];
    const alias = projectAccessAlias(project);
    if (!alias) throw new Error(`project '${project.key}' requires a valid access alias`);
    const environments = enabled.map((env) => {
      const accountId = accountIds.projects?.[project.key]?.[env.key];
      if (!accountId) throw new Error(`missing verified account binding for ${project.key}/${env.key}`);
      if (inventory) {
        const owner = inventory.accounts[`project/${project.key}/${env.key}`];
        if (owner?.accountId !== accountId || owner.accountName !== env.accountName || owner.email !== env.email || inventory.retirements?.[accountId]) {
          throw new Error(`invalid native account binding for ${project.key}/${env.key}`);
        }
      }
      return { key: env.key, accountId };
    });
    return [{ key: project.key, alias, environments }];
  });
  return parseProjectAccessPlan({ version: 1, revision, installationId, homeRegion, ...{
    instanceArn: identityCenter.instanceArn, identityStoreId: identityCenter.identityStoreId,
  }, excludedAccountIds: [managementAccountId, accountIds.orgInfra,
    ...new Set([accountIds.dns, inventory?.accounts['foundation/dns']?.accountId].filter((id): id is string => !!id)),
    ...(config.importedAccounts ?? []).map(({ accountId }) => accountId)], projects });
}
