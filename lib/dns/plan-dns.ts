import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';

export interface DnsDelegationPlan {
  zoneName: string;
  childAccountId: string;
  roleName: string;
}
export interface DnsChildPlan {
  accountId: string;
  zoneName: string;
  parentDomain: string;
}
export interface DnsAliasPlan {
  recordName: string;
  targetDnsName: string;
}
export interface DnsDeployPlan {
  central: { parentDomains: string[]; delegations: DnsDelegationPlan[] } | null;
  children: DnsChildPlan[];
  aliases: DnsAliasPlan[];
  warnings: string[];
}

const pascal = (value: string) =>
  value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/**
 * Pure DNS deploy plan. Only `delegated`-mode envs produce work; sibling
 * zones keep beta/prod authority separate. Role names are deterministic so
 * central and child sides agree without a state file.
 */
export function planDnsDeploys(input: { config: OrganizationConfig; generated: GeneratedConfig }): DnsDeployPlan {
  const { config, generated } = input;
  const delegations: DnsDelegationPlan[] = [];
  const children: DnsChildPlan[] = [];
  const projectIds = generated.accountIds.projects ?? {};

  for (const project of config.projects) {
    const ids = projectIds[project.key] ?? {};
    const envs: { label: string; accountKey: string; dns?: { parentDomain?: string; mode: 'none' | 'shared' | 'delegated' }; enabled?: boolean }[] = [
      { label: 'beta', accountKey: 'beta', dns: project.environments.beta?.dns, enabled: project.environments.beta?.enabled },
      { label: 'prod', accountKey: 'prod', dns: project.environments.prod?.dns, enabled: project.environments.prod?.enabled },
      ...(project.environments.sandbox ?? []).map((s) => ({ label: s.name, accountKey: s.name, dns: s.dns, enabled: s.enabled })),
    ];
    for (const env of envs) {
      if (!env.enabled || env.dns?.mode !== 'delegated') continue;
      const parentDomain = env.dns?.parentDomain ?? '';
      if (!config.dns.parentDomains.includes(parentDomain)) {
        throw new Error(`project ${project.key}: delegated zone needs parentDomain in dns.parentDomains`);
      }
      const accountId = ids[env.accountKey] ?? '';
      if (accountId === '') {
        throw new Error(`project ${project.key}: no discovered account for env ${env.label}`);
      }
      const zoneName = `${env.label}.${project.key}.${parentDomain}`;
      delegations.push({ zoneName, childAccountId: accountId, roleName: `OrgForgeDelegation${pascal(env.label)}${pascal(project.key)}` });
      children.push({ accountId, zoneName, parentDomain });
    }
  }
  const { aliases, warnings } = aliasesFor(config, new Set(delegations.map((d) => d.zoneName)));
  if (config.dns.parentDomains.length === 0 || (delegations.length === 0 && aliases.length === 0)) {
    return { central: null, children: [], aliases, warnings };
  }
  return { central: { parentDomains: config.dns.parentDomains, delegations }, children, aliases, warnings };
}

function aliasesFor(config: OrganizationConfig, delegatedZones: Set<string> = new Set()): { aliases: DnsAliasPlan[]; warnings: string[] } {
  const aliases: DnsAliasPlan[] = [];
  const warnings: string[] = [];
  for (const project of config.projects) {
    const alias = project.dns?.topLevelAlias;
    if (!alias) continue;
    if (delegatedZones.has(alias.record)) {
      throw new Error(`project ${project.key}: alias ${alias.record} collides with a delegated zone name`);
    }
    if (!alias.target) {
      warnings.push(`project ${project.key}: alias ${alias.record} has no target endpoint — skipping until target is set`);
      continue;
    }
    aliases.push({ recordName: alias.record, targetDnsName: alias.target });
  }
  return { aliases, warnings };
}
