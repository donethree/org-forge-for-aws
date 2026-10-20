import { envOutputKey, projectStackName } from '../management/org-forge-project-stack.js';
import { MGMT_OWNERSHIP_STACK, permissionSetArnsFromOutputs } from '../access/permission-set-outputs.js';
import { MANAGEMENT_PERMISSION_SET } from '../access/resolve-access.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';

export interface RediscoverInput {
  config: OrganizationConfig;
  previous: GeneratedConfig | null;
  topologyOutputs: Record<string, Record<string, string>>;
  organizationId: string;
  rootId: string;
  homeRegion: string;
  instances?: { instanceArn: string; identityStoreId: string }[];
}

function required(outputs: Record<string, string> | undefined, stack: string, key: string): string {
  const value = outputs?.[key] ?? '';
  if (value === '') {
    throw new Error(`incomplete topology outputs: ${stack} is missing ${key} — regenerate after a successful deploy`);
  }
  return value;
}

/** Bootstrap-stack keys: fresh outputs win, recorded previous values stand in, else fail closed. */
function bootstrapOrPrevious(outputs: Record<string, string> | undefined, previous: string, stack: string, key: string): string {
  const value = outputs?.[key] ?? previous;
  if (value === '') {
    throw new Error(`incomplete topology outputs: ${stack} is missing ${key} and no recorded value exists — bootstrap first`);
  }
  return value;
}/**
 * Pure merge of fresh stack outputs into the generated contract.
 * Previous identity block passes through unless new instances are given.
 */
export function rediscoverGenerated(input: RediscoverInput): GeneratedConfig {
  const { config, topologyOutputs } = input;
  const bootstrap = topologyOutputs['OrgForgeBootstrapStack'] ?? {};
  const foundation = topologyOutputs['OrgForgeFoundationStack'] ?? {};

  if (!input.previous || input.previous.managementAccountId === '') {
    throw new Error('incomplete generated state: no recorded management account — bootstrap first');
  }

  const projects: Record<string, Record<string, string>> = {};
  for (const project of config.projects) {
    const outputs = topologyOutputs[projectStackName(project.key)] ?? {};
    const envIds: Record<string, string> = {};
    if (project.environments.beta?.enabled) envIds['beta'] = required(outputs, projectStackName(project.key), envOutputKey('beta'));
    if (project.environments.prod?.enabled) envIds['prod'] = required(outputs, projectStackName(project.key), envOutputKey('prod'));
    for (const sandbox of project.environments.sandbox ?? []) {
      if (!sandbox.enabled) continue;
      envIds[sandbox.name] = required(outputs, projectStackName(project.key), envOutputKey('sandbox', sandbox.name));
    }
    projects[project.key] = envIds;
  }

  return {
    managementAccountId: input.previous.managementAccountId,
    organizationId: input.organizationId,
    rootId: input.rootId,
    homeRegion: input.homeRegion,
    ouIds: {
      infrastructure: bootstrapOrPrevious(bootstrap, input.previous.ouIds.infrastructure, 'OrgForgeBootstrapStack', 'InfrastructureOuId'),
      applications: bootstrapOrPrevious(bootstrap, input.previous.ouIds.applications, 'OrgForgeBootstrapStack', 'ApplicationsOuId'),
    },
    accountIds: {
      orgInfra: bootstrapOrPrevious(bootstrap, input.previous.accountIds.orgInfra, 'OrgForgeBootstrapStack', 'OrgInfraAccountId'),
      source: bootstrapOrPrevious(bootstrap, input.previous.accountIds.source, 'OrgForgeBootstrapStack', 'SourceAccountId'),
      ...(config.foundation.dns.enabled ? { dns: required(foundation, 'OrgForgeFoundationStack', 'DnsAccountId') } : {}),
      ...(config.foundation.images.enabled ? { images: required(foundation, 'OrgForgeFoundationStack', 'ImagesAccountId') } : {}),
      projects,
    },
    identityCenter: withOwnedPermissionSetArns(
      input.instances?.[0] ?? input.previous.identityCenter,
      topologyOutputs[MGMT_OWNERSHIP_STACK],
    ),
  };
}

/**
 * Persist management-owned permission-set ARNs so the composer's delegated
 * wave-1 stack consumes them instead of duplicating ownership.
 */
function withOwnedPermissionSetArns(
  identityCenter: { instanceArn: string; identityStoreId: string },
  ownershipOutputs: Record<string, string> | undefined,
): { instanceArn: string; identityStoreId: string; permissionSetArns?: Record<string, string> } {
  if (!ownershipOutputs) return identityCenter;
  const arns = permissionSetArnsFromOutputs([MANAGEMENT_PERMISSION_SET], ownershipOutputs);
  return { ...identityCenter, permissionSetArns: arns };
}
