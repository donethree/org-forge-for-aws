import { parentZoneOutputKey } from '../dns/central-domain-stack.js';
import { planDnsDeploys } from '../dns/plan-dns.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import type { MemberDeployTarget } from './deploy-members.js';

export const ACCESS_STACK = 'OrgForgeAccessStack';
export const CENTRAL_STACK = 'CentralDomainStack';
export const APP_REPOS_STACK = 'AppReposStack';
export const IMAGES_STACK = 'ImagesStack';

const pascal = (value: string) =>
  value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

export function childZoneStackName(envLabel: string, projectKey: string): string {
  return `OrgForgeChildZone${pascal(envLabel)}${pascal(projectKey)}`;
}

export function projectPipelineStackName(projectKey: string): string {
  return `OrgForgeProjectPipeline${pascal(projectKey)}`;
}

/** Context-key convention so runtime outputs reach `cdk deploy -c` synth. */
export function childContextKeys(stackName: string): { parentZoneIdKey: string; delegationRoleArnKey: string } {
  return { parentZoneIdKey: `${stackName}.parentZoneId`, delegationRoleArnKey: `${stackName}.delegationRoleArn` };
}

/** Wave-1 member targets (independent): access, central DNS, app repos, images, project pipelines. */
export function buildWave1Targets(input: { config: OrganizationConfig; generated: GeneratedConfig }): MemberDeployTarget[] {
  const { config, generated } = input;
  const region = config.homeRegion;
  const targets: MemberDeployTarget[] = [
    { name: 'access', accountId: generated.accountIds.orgInfra, region, stackName: ACCESS_STACK },
  ];
  const dns = planDnsDeploys({ config, generated });
  if (dns.central && generated.accountIds.dns) {
    targets.push({ name: 'dns-central', accountId: generated.accountIds.dns, region, stackName: CENTRAL_STACK });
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

/** Wave-2 children targets: parent zone IDs from central outputs, role ARNs deterministic. */
export function buildChildrenTargets(
  input: { config: OrganizationConfig; generated: GeneratedConfig },
  centralOutputs: Record<string, string>,
): MemberDeployTarget[] {
  const { config, generated } = input;
  const dns = planDnsDeploys({ config, generated });
  const projectIds = generated.accountIds.projects ?? {};
  return dns.children.map((child) => {
    const parentZoneId = centralOutputs[parentZoneOutputKey(child.parentDomain)] ?? '';
    if (parentZoneId === '') {
      throw new Error(`central outputs missing ${parentZoneOutputKey(child.parentDomain)} for ${child.zoneName}`);
    }
    const delegation = (dns.central?.delegations ?? []).find((d) => d.zoneName === child.zoneName)!;
    const envLabel = child.zoneName.split('.')[0];
    const projectKey = child.zoneName.split('.')[1];
    const stackName = childZoneStackName(envLabel, projectKey);
    const keys = childContextKeys(stackName);
    return {
      name: `dns-${child.zoneName}`,
      accountId: child.accountId,
      region: config.homeRegion,
      stackName,
      context: {
        [keys.parentZoneIdKey]: parentZoneId,
        [keys.delegationRoleArnKey]: `arn:aws:iam::${generated.accountIds.dns}:role/${delegation.roleName}`,
      },
    };
  });
}
