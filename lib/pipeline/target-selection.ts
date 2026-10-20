import type { GeneratedConfig } from '../config/generate.js';
import { pascalProjectKey, type OrganizationConfig, type ProjectConfig } from '../config/schema.js';

export const CENTRAL_STACK = 'CentralDomainStack';
export const APP_REPOS_STACK = 'AppReposStack';
export const IMAGES_STACK = 'ImagesStack';

export function projectPipelineStackName(projectKey: string): string { return `OrgForgeProjectPipeline${pascalProjectKey(projectKey)}`; }

export function projectHasPipeline(project: ProjectConfig, accountIds?: Record<string, string>): boolean {
  if (project.repository === false) return false;
  const keys = [
    ...(project.environments.beta?.enabled ? ['beta'] : []),
    ...(project.environments.prod?.enabled ? ['prod'] : []),
    ...(project.environments.sandbox ?? []).filter((s) => s.enabled).map((s) => s.name),
  ];
  return keys.some((key) => accountIds === undefined || !!accountIds[key]);
}

export function activePipelineProjects(config: OrganizationConfig, generated: GeneratedConfig): ProjectConfig[] {
  return config.projects.filter((project) => projectHasPipeline(project, generated.accountIds.projects?.[project.key] ?? {}));
}

export function shouldProvisionCentralZone(input: { config: OrganizationConfig; generated: GeneratedConfig }): boolean {
  const { config, generated } = input;
  return config.dns.createHostedZone && config.dns.parentDomains.length > 0 && config.foundation.dns.enabled && !!generated.accountIds.dns;
}
