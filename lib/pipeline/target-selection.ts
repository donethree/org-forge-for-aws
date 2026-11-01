import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig, ProjectConfig } from '../config/schema.js';

export const CENTRAL_STACK = 'CentralDomainStack';
export const APP_REPOS_STACK = 'AppReposStack';
/** Repositories can receive source before any workload account is ready. */
export function activeRepositoryProjects(config: OrganizationConfig, _generated: GeneratedConfig): ProjectConfig[] {
  return config.projects.filter((project) => typeof project.repository === 'string');
}

export function shouldProvisionCentralZone(input: { config: OrganizationConfig; generated: GeneratedConfig }): boolean {
  const { config, generated } = input;
  return config.dns.createHostedZone && config.dns.parentDomains.length > 0 && config.foundation.dns.enabled && !!generated.accountIds.dns;
}
