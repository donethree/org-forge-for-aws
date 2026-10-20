import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import { pascalProjectKey } from '../config/schema.js';
import type { MemberDeployTarget } from './deploy-members.js';
import { DELEGATED_ACCESS_STACK } from '../access/permission-set-outputs.js';

export const ACCESS_STACK = DELEGATED_ACCESS_STACK;
export const CENTRAL_STACK = 'CentralDomainStack';
export const APP_REPOS_STACK = 'AppReposStack';
export const IMAGES_STACK = 'ImagesStack';

export function projectPipelineStackName(projectKey: string): string {
  return `OrgForgeProjectPipeline${pascalProjectKey(projectKey)}`;
}

/**
 * Single gate for the opt-in central zone: synth (`bin/organization.ts`) and
 * deploy (`buildWave1Targets`) paths must agree, or a flagged-off run can
 * synthesize a stack no deploy path handles.
 */
export function shouldProvisionCentralZone(input: {
  config: OrganizationConfig;
  generated: GeneratedConfig;
}): boolean {
  const { config, generated } = input;
  return (
    config.dns.createHostedZone &&
    config.dns.parentDomains.length > 0 &&
    config.foundation.dns.enabled &&
    !!generated.accountIds.dns
  );
}

/** Wave-1 member targets (independent): access, opt-in central DNS, app repos, images, project pipelines. */
export function buildWave1Targets(input: { config: OrganizationConfig; generated: GeneratedConfig }): MemberDeployTarget[] {
  const { config, generated } = input;
  const region = config.homeRegion;
  const targets: MemberDeployTarget[] = config.identity.enabled ? [
    { name: 'access', accountId: generated.accountIds.orgInfra, region, stackName: ACCESS_STACK },
  ] : [];
  const dnsAccountId = generated.accountIds.dns;
  if (shouldProvisionCentralZone({ config, generated }) && dnsAccountId) {
    targets.push({ name: 'dns-central', accountId: dnsAccountId, region, stackName: CENTRAL_STACK });
  }
  if (config.projects.some((p) => p.repository !== false)) {
    targets.push({ name: 'app-repos', accountId: generated.accountIds.source, region, stackName: APP_REPOS_STACK });
  }
  if (config.projects.length > 0 && generated.accountIds.images) {
    targets.push({ name: 'images', accountId: generated.accountIds.images, region, stackName: IMAGES_STACK });
  }
  for (const project of config.projects) {
    targets.push({
      name: `pipeline-${project.key}`,
      accountId: generated.accountIds.orgInfra,
      region,
      stackName: projectPipelineStackName(project.key),
    });
  }
  return targets;
}
