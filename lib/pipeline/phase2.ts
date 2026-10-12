import { App, type Stack } from 'aws-cdk-lib';
import { projectStackName } from '../management/org-forge-project-stack.js';
import { OrgForgeFoundationStack } from '../management/org-forge-foundation-stack.js';
import { OrgForgeProjectStack } from '../management/org-forge-project-stack.js';
import { rediscoverGenerated } from './rediscover.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import type { PreflightResult } from '../bootstrap/preflight.js';

export interface Phase2TopologyStack {
  stackName: string;
  templateBody: string;
}
export interface Phase2Deps {
  preflight(config: unknown): Promise<PreflightResult>;
  checkStable(current: OrganizationConfig): Promise<void>;
  synthStacks(config: OrganizationConfig, ouIds: { infrastructure: string; applications: string }): Phase2TopologyStack[];
  deploy(stacks: Phase2TopologyStack[]): Promise<Record<string, Record<string, string>>>;
  discover(): Promise<{ organizationId: string; rootId: string; instances: { instanceArn: string; identityStoreId: string }[] }>;
  persist(generated: GeneratedConfig): Promise<void>;
  init(input: { accounts: { name: string; accountId: string }[]; region: string }): Promise<unknown>;
}
export interface Phase2Input {
  config: OrganizationConfig;
  previous: GeneratedConfig | null;
  extraManagementStacks?: Phase2TopologyStack[];
}

/** In-process synthesis of the management topology templates (no CLI). */
export function defaultSynthStacks(
  app: App,
  config: OrganizationConfig,
  ouIds: { infrastructure: string; applications: string },
): Phase2TopologyStack[] {
  const stacks: Stack[] = [
    new OrgForgeFoundationStack(app, 'OrgForgeFoundationStack', { config, infrastructureOuId: ouIds.infrastructure }),
    ...config.projects.map(
      (project) => new OrgForgeProjectStack(app, projectStackName(project.key), { project, applicationsOuId: ouIds.applications }),
    ),
  ];
  const assembly = app.synth();
  return stacks.map((stack) => {
    const artifact = assembly.getStackArtifact(stack.artifactId);
    return { stackName: stack.stackName, templateBody: JSON.stringify((artifact as { template: unknown }).template) };
  });
}

/** Steady-state topology loop: gates → deploy → rediscover → persist → init. */
export async function runPhase2(deps: Phase2Deps, input: Phase2Input): Promise<GeneratedConfig> {
  const { config, previous } = input;
  const preflight = await deps.preflight(config);
  if (!preflight.ok) {
    throw new Error(`preflight failed: ${preflight.failures.join('; ')} (no changes were made)`);
  }
  await deps.checkStable(config);
  if (!previous || previous.managementAccountId === '') {
    throw new Error('no recorded management account: run bootstrap first');
  }
  const stacks = deps.synthStacks(config, previous.ouIds);
  const outputs = await deps.deploy([...stacks, ...(input.extraManagementStacks ?? [])]);
  const { organizationId, rootId, instances } = await deps.discover();
  const generated = rediscoverGenerated({
    config,
    previous,
    topologyOutputs: outputs,
    organizationId,
    rootId,
    homeRegion: config.homeRegion,
    instances,
  });
  await deps.persist(generated);
  const accounts = [
    ...(generated.accountIds.dns ? [{ name: 'dns', accountId: generated.accountIds.dns }] : []),
    ...(generated.accountIds.images ? [{ name: 'images', accountId: generated.accountIds.images }] : []),
    ...Object.entries(generated.accountIds.projects ?? {}).flatMap(([project, envs]) =>
      Object.entries(envs).map(([env, accountId]) => ({ name: `${project}/${env}`, accountId })),
    ),
  ];
  await deps.init({ accounts, region: config.homeRegion });
  return generated;
}
