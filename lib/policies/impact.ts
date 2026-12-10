import type { OrganizationConfig, ProjectConfig } from '../config/schema.js';
import { regionScpId, type ScpSelection } from './catalog/contracts.js';
import { bedrockProfileRegionScpId } from './catalog/advanced-controls.js';
import type { ScpEvidence } from './evidence.js';
import type { ScpTargetKey } from './scp-names.js';

function environments(project: ProjectConfig) {
  const { beta, prod, sandbox } = project.environments;
  return [...(beta ? [{ key: 'beta', ...beta }] : []), ...(prod ? [{ key: 'prod', ...prod }] : []),
    ...(sandbox ?? []).map((env) => ({ key: env.name, ...env }))];
}

export function verifyScpRegions(config: OrganizationConfig): void {
  const allowed = (selections: readonly ScpSelection[]) => {
    let regions: readonly string[] | undefined;
    for (const selection of selections) {
      if (typeof selection !== 'object' || (selection.id !== regionScpId && selection.id !== bedrockProfileRegionScpId)) continue;
      const allow = selection.allowedRegions;
      regions = regions ? regions.filter((region) => allow.includes(region)) : allow;
    }
    return regions;
  };
  const verify = (scope: ScpTargetKey, allow: readonly string[] | undefined, required: readonly string[]) => {
    const missing = allow && [...new Set(required.filter((r) => !allow.includes(r)))].sort();
    if (missing?.length) throw new Error(`SCP Region selection at ${scope} excludes required Region(s): ${missing.join(', ')}`);
  };
  const required = (projects: readonly ProjectConfig[]) => [config.homeRegion,
    ...projects.flatMap((p) => environments(p).filter((e) => e.enabled).flatMap((e) => e.deployRegions ?? []))];
  const root = allowed(config.security.scps);
  verify('root', root, required(config.projects));
  for (const project of config.projects) {
    const regions = allowed(project.scps);
    verify(`project/${project.key}`, regions, required([project]));
    if (regions) verify('root', root, regions);
  }
}

export interface ScpTopologyIssue {
  key: string;
  detail: string;
  scopes: ScpTargetKey[];
}

export function describeScpTopologyImpact(config: OrganizationConfig, evidence: ScpEvidence) {
  const pending: ScpTopologyIssue[] = [];
  const retained: { key: string; accountId: string }[] = [];
  const parents = new Map(evidence.hierarchy.accounts.map((a) => [a.id, a.parentId]));
  const scopesOf = (id: string | undefined): ScpTargetKey[] => id ? [...evidence.targets.values()].filter((t) => t.accounts.includes(id)).map((t) => t.key) : [];
  const issue = (key: string, detail: string, target?: ScpTargetKey, id?: string) => pending.push({ key, detail,
    scopes: [...new Set<ScpTargetKey>(['root', ...(target ? [target] : []), ...scopesOf(id)])].sort() });
  const declared = new Set<string>();
  if (config.foundation.dns.enabled) {
    const id = evidence.inventory.accounts['foundation/dns']?.accountId;
    if (!id || !parents.has(id)) issue('foundation/dns', 'DNS account creation or placement unverified');
  }
  for (const project of config.projects) {
    const key = `project/${project.key}` as const;
    const target = evidence.targets.get(key);
    if (!target) issue(key, 'project OU creation pending');
    for (const env of environments(project)) {
      const logical = `${key}/${env.key}`;
      const account = evidence.inventory.accounts[logical];
      if (env.enabled) {
        declared.add(logical);
        if (!account?.accountId || !target || !target.accounts.includes(account.accountId)) {
          issue(logical, 'enabled account creation or placement unverified', key, account?.accountId);
        }
      } else if (account?.accountId && parents.has(account.accountId)) {
        declared.add(logical);
        retained.push({ key: logical, accountId: account.accountId });
      }
    }
  }
  for (const account of Object.values(evidence.inventory.accounts)) {
    if (account.projectKey && account.accountId && !declared.has(account.key) && parents.has(account.accountId)) {
      retained.push({ key: account.key, accountId: account.accountId });
    }
  }
  for (const entry of config.importedAccounts ?? []) {
    const parent = evidence.hierarchy.ous.find((ou) => ou.id === parents.get(entry.accountId));
    if (!parent || parent.parentId !== evidence.hierarchy.rootId || parent.name !== entry.ouName || [...evidence.targets.values()].some((target) => target.id === parent.id)) {
      issue(`imported/${entry.key}`, 'import destination not yet observed; ownership is verified by the existing import reconciler', undefined, entry.accountId);
    }
  }
  return { pending: pending.sort((a, b) => a.key.localeCompare(b.key)), retained: retained.sort((a, b) => a.key.localeCompare(b.key)) };
}
