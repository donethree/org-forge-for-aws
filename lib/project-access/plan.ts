import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig, ProjectConfig } from '../config/schema.js';
import type { InventorySnapshot } from '../inventory/types.js';
import { projectStackName } from '../config/names.js';
import { aliasPattern, parseProjectAccessPlan, type ProjectAccessPlanV1 } from './model.cjs';
export { isProductionEnv, parseProjectAccessPlan, projectGrants, type ProjectAccessPlanV1 } from './model.cjs';

export function verifyProjectEnrollment(config: OrganizationConfig, ownedKeys: ReadonlySet<string>): void {
  for (const { key, templateVersion } of config.projects) {
    if (ownedKeys.has(key)) continue;
    if (templateVersion !== '1.0') throw new Error(`new project '${key}' requires template version '1.0'`);
    if (!aliasPattern.test(key)) throw new Error(`new project '${key}' must match ${aliasPattern}`);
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
    const name = projectStackName(key);
    const registration = inventory.manifest.stacks[name];
    const stack = inventory.stacks[name];
    const installation = inventory.manifest.installation;
    if (registration?.templateVersion === '1.0' && registration.state === 'owned' && stack?.stackName === name &&
        stack.tags['org-forge:installation'] === installation.installationId &&
        stack.stackId.startsWith(`arn:aws:cloudformation:${installation.homeRegion}:${installation.managementAccountId}:stack/${name}/`) &&
        ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.status)) eligible.add(key);
  }
  return eligible;
}

/** Called only with the fresh projection after structural Reconcile verification. */
export function buildProjectAccessPlan({ config, generated, revision, eligibleProjectKeys }: {
  config: OrganizationConfig; generated: GeneratedConfig; revision: string; eligibleProjectKeys: ReadonlySet<string>;
}): ProjectAccessPlanV1 | null {
  if (!config.identity.enabled || !eligibleProjectKeys.size) return null;
  const candidates = config.projects.filter(({ key, templateVersion }) => templateVersion === '1.0' && eligibleProjectKeys.has(key))
    .sort((a, b) => a.key.localeCompare(b.key));
  if (!candidates.length) return null;
  if (config.homeRegion !== generated.homeRegion) throw new Error('project access Region disagrees with verified inventory');
  const { managementAccountId, organizationId, homeRegion, identityCenter, accountIds } = generated;
  const installationId = `org-forge:${managementAccountId}:${organizationId}`;
  const inventory = generated.inventory;
  if (inventory && (inventory.installation.installationId !== installationId || inventory.installation.homeRegion !== homeRegion ||
      inventory.installation.organizationName !== config.organizationName || inventory.accounts['foundation/source']?.accountId !== accountIds.source ||
      inventory.accounts['foundation/org-infra']?.accountId !== accountIds.orgInfra ||
      (config.foundation.dns.enabled && inventory.accounts['foundation/dns']?.accountId !== accountIds.dns))) {
    throw new Error('project access foundation account bindings disagree with verified inventory');
  }
  const projects = candidates.flatMap((project) => {
    const alias = projectAccessAlias(project);
    if (!alias) throw new Error(`new project '${project.key}' requires a valid access alias`);
    const environments = projectEnvironments(project).filter((env) => env.enabled).map((env) => {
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
    return [{ key: project.key, alias, environments, repository: project.repository === false ? null : {
      arn: `arn:aws:codecommit:${homeRegion}:${accountIds.source}:${project.repository}`, deliveryBranch: project.delivery.branch,
    } }];
  });
  return parseProjectAccessPlan({ version: 1, revision, installationId, homeRegion, ...{
    instanceArn: identityCenter.instanceArn, identityStoreId: identityCenter.identityStoreId,
  }, sourceAccountId: accountIds.source, excludedAccountIds: [managementAccountId, accountIds.orgInfra,
    ...new Set([accountIds.dns, inventory?.accounts['foundation/dns']?.accountId].filter((id): id is string => !!id)),
    ...(config.importedAccounts ?? []).map(({ accountId }) => accountId)], projects });
}
