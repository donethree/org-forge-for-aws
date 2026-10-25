import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';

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
 * everywhere + PlatformOperator on foundation; Developers get sandbox-deploy
 * and beta/prod read-only plus CodeCommit on source; ReleaseApprovers approve
 * on the org-infra account, where pipeline approval actions execute.
 * Management list is OrganizationAdmin-only.
 */
export function resolveAccessAssignments(input: {
  config: OrganizationConfig;
  generated: GeneratedConfig;
}): { member: AccessAssignment[]; management: AccessAssignment[] } {
  const { config } = input;
  if (!config.identity.enabled) return { member: [], management: [] };
  const { generated } = input;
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
    ...(config.foundation.images.enabled ? [{ name: config.foundation.images.accountName, id: generated.accountIds.images ?? '' }] : []),
  ];
  for (const account of foundation) {
    if (!account.id) continue;
    member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: account.id, accountName: account.name });
    member.push({ group: 'OrgAdmins', permissionSet: 'PlatformOperator', accountId: account.id, accountName: account.name });
  }
  if (generated.accountIds.source) {
    member.push({ group: 'Developers', permissionSet: 'CodeCommitDeveloper', accountId: generated.accountIds.source, accountName: config.foundation.source.accountName });
  }
  // Approval actions run on pipelines in org-infra, so the approver session
  // must exist there — not on prod accounts where pipelines never deploy.
  if (generated.accountIds.orgInfra) {
    member.push({ group: 'ReleaseApprovers', permissionSet: 'ReleaseApprover', accountId: generated.accountIds.orgInfra, accountName: config.foundation.orgInfra.accountName });
  }

  const projectIds = generated.accountIds.projects ?? {};
  for (const project of config.projects) {
    const ids = projectIds[project.key] ?? {};
    if (project.environments.beta?.enabled && ids['beta']) {
      member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids['beta'], accountName: project.environments.beta.accountName });
      member.push({ group: 'Developers', permissionSet: 'EnvironmentReadOnly', accountId: ids['beta'], accountName: project.environments.beta.accountName });
    }
    if (project.environments.prod?.enabled && ids['prod']) {
      member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids['prod'], accountName: project.environments.prod.accountName });
      member.push({ group: 'Developers', permissionSet: 'EnvironmentReadOnly', accountId: ids['prod'], accountName: project.environments.prod.accountName });
    }
    for (const sandbox of project.environments.sandbox ?? []) {
      if (sandbox.enabled && ids[sandbox.name]) {
        member.push({ group: 'OrgAdmins', permissionSet: MANAGEMENT_PERMISSION_SET, accountId: ids[sandbox.name], accountName: sandbox.accountName });
        member.push({ group: 'Developers', permissionSet: 'SandboxDeveloper', accountId: ids[sandbox.name], accountName: sandbox.accountName });
      }
    }
  }
  return { member, management };
}
