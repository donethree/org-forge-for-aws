import type { OrganizationConfig } from '../config/schema.js';
import { parsePipelineBinding, type OrganizationPipelineBinding } from '../infrastructure/pipeline-binding.js';
import { buildProjectAccessPlan, projectEnvironments, selectNewProjectAccessKeys } from './plan.js';
import { projectProfileCoordinates } from './profile-binding.js';
import { readProjectAccessHandoff } from './reconcile-handoff.js';
import { ensureProjectAccessBinding, expectedProjectAccessBinding, type ProjectAccessBindingParameter } from './runtime-binding.js';

export const PROJECT_ACCESS_FUNCTION = 'OrgForgeProjectAccess';
const MAX_PAYLOAD_BYTES = 6_000_000;

interface InvocationDeps {
  parameter: ProjectAccessBindingParameter;
  invoke(input: { FunctionName: string; InvocationType: 'RequestResponse'; Payload: Uint8Array }): Promise<{
    StatusCode?: number; ExecutedVersion?: string; FunctionError?: string; Payload?: Uint8Array;
  }>;
  write(message: string): void;
}

interface ReconcileInvocation {
  config: OrganizationConfig; handoffPath: string; revision: string; functionVersionArn: string; pipelineBinding: OrganizationPipelineBinding;
}

/** Call only after the same approved build's phase2 command exits successfully. */
export async function runProjectAccessFromHandoff({ config, handoffPath, revision, pipelineBinding, functionVersionArn }: ReconcileInvocation,
  deps: InvocationDeps): Promise<void> {
  if (!config.identity.enabled) return;
  const binding = parsePipelineBinding(pipelineBinding);
  const context = readProjectAccessHandoff(handoffPath, revision);
  const eligibleProjectKeys = selectNewProjectAccessKeys(context.inventory, config.projects.map(({ key }) => key));
  // A final handoff cannot silently omit a grant-bearing project from the batch.
  for (const project of config.projects) {
    const enabled = projectEnvironments(project).find((env) => env.enabled);
    if (enabled && !eligibleProjectKeys.has(project.key)) throw new Error(`missing verified account binding for ${project.key}/${enabled.key}`);
  }
  const plan = buildProjectAccessPlan({ config, generated: context.generated, revision, eligibleProjectKeys });
  if (!plan || !plan.projects.some((project) => project.environments.length)) return;
  const expected = expectedProjectAccessBinding(binding, context);
  const prefix = `arn:aws:lambda:${binding.homeRegion}:${binding.orgInfraAccountId}:function:${PROJECT_ACCESS_FUNCTION}:`;
  const version = functionVersionArn.slice(prefix.length);
  if (!functionVersionArn.startsWith(prefix) || !/^[1-9]\d*$/.test(version)) throw new Error('project access Lambda must be a qualified version in the bound org-infra account and Region');
  const payload = Buffer.from(JSON.stringify(plan));
  if (payload.byteLength > MAX_PAYLOAD_BYTES) throw new Error('project access plan exceeds the synchronous Lambda payload limit');
  const projectConfigs = new Map(config.projects.map((p) => [p.key, p]));
  const records = plan.projects.filter((p) => p.environments.length).map((project) => {
    const envs = new Map(projectEnvironments(projectConfigs.get(project.key)!).map((env) => [env.key, env]));
    return projectProfileCoordinates.parse({ version: 1, revision: plan.revision, key: project.key, alias: project.alias, ssoRegion: plan.homeRegion,
      environments: project.environments.map((env) => ({ ...env, region: envs.get(env.key)?.deployRegions?.[0] ?? plan.homeRegion })) });
  });
  await ensureProjectAccessBinding(expected, deps.parameter);
  const result = await deps.invoke({ FunctionName: functionVersionArn, InvocationType: 'RequestResponse', Payload: payload });
  if (result.StatusCode !== 200 || result.FunctionError || result.ExecutedVersion !== version || !result.Payload) {
    throw new Error('project access Lambda did not successfully execute the qualified version');
  }
  let summary: Record<string, unknown> | undefined;
  try { summary = JSON.parse(Buffer.from(result.Payload).toString('utf8')); } catch { /* invalid response, handled below */ }
  if (Object.keys(summary ?? {}).length !== 5 || summary?.revision !== plan.revision || summary.checkedProjects !== plan.projects.length ||
      ['createdGroups', 'createdSets', 'createdAssignments'].some((key) => !Number.isSafeInteger(summary[key]) || Number(summary[key]) < 0)) {
    throw new Error('project access Lambda response did not confirm the approved revision and project count');
  }
  for (const record of records) deps.write(`ORG_FORGE_PROJECT_PROFILE_BINDING ${JSON.stringify(record)}`);
}
