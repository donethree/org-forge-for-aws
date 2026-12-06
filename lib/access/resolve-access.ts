import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import { diagnosticsRequested, DIAGNOSTICS_GROUP, DIAGNOSTICS_PERMISSION_SET } from './diagnostics-model.js';

export interface AccessAssignment {
  group: string;
  permissionSet: string;
  accountId: string;
  accountName: string;
}

const KNOWN_GROUPS = new Set(['OrgAdmins', 'Developers', 'ReleaseApprovers']);

/**
 * Locked convention: this permission set is assigned in the management
 * account, so it MUST be management-owned (`OrgForgeAccessOwnershipStack`).
 */
export const MANAGEMENT_PERMISSION_SET = 'OrganizationAdmin';

/**
 * Locked assignment convention (spec §10): OrgAdmins hold OrganizationAdmin
 * everywhere + PlatformOperator on foundation; optional legacy Developers get
 * legacy sandbox, beta/prod, and CodeCommit access only; ReleaseApprovers approve
 * in source and org-infra (the permission-set policy limits actual pipelines).
 * Diagnostics adds an independent group/set without changing legacy mappings.
 * The returned lists identify the execution account, not the target account:
 * a permission set provisioned in management cannot be assigned by delegation.
 */
export function resolveAccessAssignments(input: {
  config: OrganizationConfig;
  generated: GeneratedConfig;
  eligibleProjectKeys?: ReadonlySet<string>;
}): { member: AccessAssignment[]; management: AccessAssignment[] } {
  const { config } = input;
  if (!config.identity.enabled) return { member: [], management: [] };
  const { generated } = input;
  const legacyDevelopers = config.identity.groups.includes('Developers');
  for (const group of config.identity.groups) {
    if (!KNOWN_GROUPS.has(group)) {
      throw new Error(`no permission mapping for group '${group}': use OrgAdmins, Developers, or ReleaseApprovers`);
    }
  }
  if (config.identity.enabled && !(MANAGEMENT_PERMISSION_SET in config.identity.permissionSets)) {
    throw new Error(`identity enabled but permission set '${MANAGEMENT_PERMISSION_SET}' (required for management assignments) is missing from config.identity.permissionSets`);
  }
  const member: AccessAssignment[] = [];
  const management: AccessAssignment[] = [{ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: generated.managementAccountId, accountName: 'management' }];

  const foundation = [
    { name: config.foundation.orgInfra.accountName, id: generated.accountIds.orgInfra },
    { name: config.foundation.source.accountName, id: generated.accountIds.source },
    ...(config.foundation.dns.enabled ? [{ name: config.foundation.dns.accountName, id: generated.accountIds.dns ?? '' }] : []),
  ];
  for (const account of foundation) {
    if (!account.id) continue;
    member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: account.id, accountName: account.name });
    member.push({ group: 'OrgAdmins', permissionSet: 'PlatformOperator', accountId: account.id, accountName: account.name });
  }
  if (generated.accountIds.source) {
    if (legacyDevelopers) member.push({ group: 'Developers', permissionSet: 'CodeCommitDeveloper', accountId: generated.accountIds.source, accountName: config.foundation.source.accountName });
    member.push({ group: 'ReleaseApprovers', permissionSet: 'ReleaseApprover', accountId: generated.accountIds.source, accountName: config.foundation.source.accountName });
  }
  // Organization approval remains in org-infra; project approval is in source.
  if (generated.accountIds.orgInfra) {
    member.push({ group: 'ReleaseApprovers', permissionSet: 'ReleaseApprover', accountId: generated.accountIds.orgInfra, accountName: config.foundation.orgInfra.accountName });
  }

  const projectIds = generated.accountIds.projects ?? {};
  for (const project of config.projects) {
    const ids = projectIds[project.key] ?? {};
    const legacyProject = legacyDevelopers && !input.eligibleProjectKeys?.has(project.key);
    if (project.environments.beta?.enabled && ids['beta']) {
      member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids['beta'], accountName: project.environments.beta.accountName });
      if (legacyProject) member.push({ group: 'Developers', permissionSet: 'EnvironmentReadOnly', accountId: ids['beta'], accountName: project.environments.beta.accountName });
    }
    if (project.environments.prod?.enabled && ids['prod']) {
      member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids['prod'], accountName: project.environments.prod.accountName });
      if (legacyProject) member.push({ group: 'Developers', permissionSet: 'EnvironmentReadOnly', accountId: ids['prod'], accountName: project.environments.prod.accountName });
    }
    for (const sandbox of project.environments.sandbox ?? []) {
      if (sandbox.enabled && ids[sandbox.name]) {
        member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids[sandbox.name], accountName: sandbox.accountName });
        if (legacyProject) member.push({ group: 'Developers', permissionSet: 'SandboxDeveloper', accountId: ids[sandbox.name], accountName: sandbox.accountName });
      }
    }
  }
  if (diagnosticsRequested(config)) {
    // The generated account map is projected from active native inventory, not
    // historical source IDs. Reuse the same enabled-account selection as admins.
    const accounts = new Map([...management, ...member.filter((a) => a.group === 'OrgAdmins')]
      .map((a) => [a.accountId, a]));
    for (const account of accounts.values()) {
      const assignment = { ...account, group: DIAGNOSTICS_GROUP, permissionSet: DIAGNOSTICS_PERMISSION_SET };
      (account.accountId === generated.managementAccountId ? management : member).push(assignment);
    }
  }
  const managementSets = new Set(management.map((a) => a.permissionSet));
  return {
    member: member.filter((a) => !managementSets.has(a.permissionSet)),
    management: [...management, ...member.filter((a) => managementSets.has(a.permissionSet))],
  };
}
