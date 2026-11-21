import { GetPipelineCommand, type CodePipelineClient, type PipelineDeclaration } from '@aws-sdk/client-codepipeline';
import { BatchGetProjectsCommand, type CodeBuildClient, type Project } from '@aws-sdk/client-codebuild';
import { DescribeStacksCommand, GetTemplateCommand, ListStackResourcesCommand, type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { parse as parseYaml } from 'yaml';
import type { OrganizationConfig } from '../config/schema.js';
import type { CfnTemplate, InventorySnapshot, OwnedStackSnapshot } from '../inventory/types.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import { validLogGroupName, type DiagnosticsLogScope } from './diagnostics-log-scope.js';

export interface ProjectPipelineLocation {
  installationId: string; projectKey: string; name: string; stackName: string;
  accountId: string; region: string; profile: string;
}
export interface ProjectPipelineReader {
  readStack(name: string): Promise<OwnedStackSnapshot | null>;
  getPipeline(name: string): Promise<PipelineDeclaration | undefined>;
  getProjects(names: string[]): Promise<Project[]>;
}
export interface ProvenPipelineLogs extends DiagnosticsLogScope { projects: string[] }

export function resolveProjectPipeline(config: OrganizationConfig, inventory: InventorySnapshot, projectKey: string, name: string): ProjectPipelineLocation {
  const project = config.projects.find((p) => p.key === projectKey);
  const registration = project?.pipelineDiagnostics?.pipelines.find((p) => p.name === name);
  if (!project || !registration) throw new Error(`register pipeline ${name} in project ${projectKey} pipelineDiagnostics first`);
  const active = selectActiveAccounts(config, inventory);
  const env = registration.account && registration.account !== 'source' ? registration.account.environment : undefined;
  const account = active.find((a) => env ? a.projectKey === projectKey && a.envKey === env : a.key === 'foundation/source');
  const region = registration.region ?? inventory.manifest.installation.homeRegion;
  const projectRegions = new Set([config.homeRegion, ...active.filter((a) => a.projectKey === projectKey).flatMap((a) => a.regions)]);
  if (!account || !projectRegions.has(region) || (env && !account.regions.includes(region))) throw new Error('pipeline hosting account/region is not active for this project');
  return { installationId: inventory.manifest.installation.installationId, projectKey, name, stackName: registration.stackName,
    accountId: account.accountId, region, profile: env ? `${projectKey}-${env}-debug` : 'source-debug' };
}

export async function discoverProjectPipelineLogs(location: ProjectPipelineLocation, reader: ProjectPipelineReader): Promise<ProvenPipelineLogs> {
  const { accountId, region, projectKey, installationId, name } = location;
  const prefix = `arn:aws:cloudformation:${region}:${accountId}:stack/`;
  const builds = new Set<string>(); const groups = new Set<string>(); const visited = new Set<string>();
  let ownsPipeline = false;
  async function visit(id: string, root = false): Promise<void> {
    const stack = await reader.readStack(id);
    if (!stack || !stack.stackId.startsWith(prefix) || !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.status)) throw new Error('project pipeline stack ownership is missing or unhealthy; complete deployment first');
    if ((root && (stack.stackName !== location.stackName || !stack.stackId.startsWith(`${prefix}${location.stackName}/`))) || (!root && stack.stackId !== id)) throw new Error('project pipeline nested stack identity mismatch');
    if (visited.has(stack.stackId) || visited.size >= 100) throw new Error('cyclic or excessive nested pipeline stacks');
    visited.add(stack.stackId);
    if (stack.tags['org-forge:installation'] && stack.tags['org-forge:installation'] !== installationId ||
        stack.tags['org-forge:project'] && stack.tags['org-forge:project'] !== projectKey) throw new Error('project pipeline ownership tags disagree');
    for (const [logical, resource] of Object.entries(stack.template.Resources)) {
      const physical = stack.physicalIds[logical];
      if (resource.Type === 'AWS::CodePipeline::Pipeline' && physical === name) ownsPipeline = true;
      if (resource.Type === 'AWS::CodeBuild::Project' && physical) builds.add(physical);
      if (resource.Type === 'AWS::Logs::LogGroup' && physical) groups.add(physical);
      if (resource.Type === 'AWS::CloudFormation::Stack') {
        if (!physical?.startsWith(prefix)) throw new Error('unproven nested pipeline stack');
        await visit(physical);
      }
    }
  }
  await visit(location.stackName, true);
  const pipeline = await reader.getPipeline(name);
  if (!ownsPipeline || pipeline?.name !== name) throw new Error('registered pipeline physical identity is unproven');
  const names = new Set<string>();
  for (const action of pipeline.stages?.flatMap((s) => s.actions ?? []) ?? []) {
    if (action.actionTypeId?.provider !== 'CodeBuild' || action.actionTypeId.owner !== 'AWS') continue;
    if (action.region && action.region !== region || action.roleArn && action.roleArn.split(':')[4] !== accountId) throw new Error('remote account/region CodeBuild pipeline actions are unsupported');
    const project = action.configuration?.ProjectName;
    if (!project || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/.test(project) || !builds.has(project)) throw new Error('pipeline build project is not owned by its registered stack lineage');
    names.add(project);
  }
  const projects = [...names].sort(); const logGroupNames = new Set<string>();
  for (let offset = 0; offset < projects.length; offset += 100) {
    const requested = projects.slice(offset, offset + 100); const actual = await reader.getProjects(requested);
    if (actual.length !== requested.length || new Set(actual.map((p) => p.name)).size !== requested.length) throw new Error('incomplete pipeline build project metadata');
    for (const project of actual) {
      if (!project.name || !requested.includes(project.name) || project.arn !== `arn:aws:codebuild:${region}:${accountId}:project/${project.name}`) throw new Error('pipeline build project identity mismatch');
      const cw = project.logsConfig?.cloudWatchLogs;
      if (cw?.status !== 'ENABLED') throw new Error('pipeline build requires enabled CloudWatch log configuration');
      const group = cw.groupName ?? `/aws/codebuild/${project.name}`;
      if (!validLogGroupName(group) || /^\/aws\/(lambda|ecs|apigateway)\//.test(group) ||
          group !== `/aws/codebuild/${project.name}` && !groups.has(group)) throw new Error('pipeline log group is invalid or not a proven dedicated build group');
      logGroupNames.add(group);
    }
  }
  return { accountId, region, logGroupNames: [...logGroupNames].sort(), projects };
}

/** Deployment-side authorization discovery only. This is not imported by local
 * helpers; it cannot change an application pipeline or its logging resources. */
export function createProjectPipelineReader(clients: { cfn: CloudFormationClient; codepipeline: CodePipelineClient; codebuild: CodeBuildClient }): ProjectPipelineReader {
  return {
    async readStack(name) {
      let stack;
      try { stack = (await clients.cfn.send(new DescribeStacksCommand({ StackName: name }))).Stacks?.[0]; }
      catch (error) { if (error instanceof Error && error.name === 'ValidationError' && /does not exist/i.test(error.message)) return null; throw error; }
      if (!stack) return null;
      if (!stack.StackId || !stack.StackName || !stack.StackStatus) throw new Error('incomplete registered pipeline stack metadata');
      const out = await clients.cfn.send(new GetTemplateCommand({ StackName: stack.StackId, TemplateStage: 'Original' }));
      if (!out.TemplateBody) throw new Error('missing registered pipeline template');
      const template = (out.TemplateBody.trimStart().startsWith('{') ? JSON.parse(out.TemplateBody) : parseYaml(out.TemplateBody)) as CfnTemplate;
      if (!template?.Resources || typeof template.Resources !== 'object' || Array.isArray(template.Resources)) throw new Error('invalid registered pipeline template');
      const physicalIds: Record<string, string> = {}; const seen = new Set<string>(); let token: string | undefined;
      do {
        const page = await clients.cfn.send(new ListStackResourcesCommand({ StackName: stack.StackId, NextToken: token }));
        for (const item of page.StackResourceSummaries ?? []) if (item.LogicalResourceId && item.PhysicalResourceId) {
          if (physicalIds[item.LogicalResourceId]) throw new Error('duplicate registered pipeline resource');
          physicalIds[item.LogicalResourceId] = item.PhysicalResourceId;
        }
        token = page.NextToken; if (token && seen.has(token)) throw new Error('repeated pipeline resource pagination token'); if (token) seen.add(token);
      } while (token);
      return { stackId: stack.StackId, stackName: stack.StackName, status: stack.StackStatus, template, physicalIds,
        outputs: Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? ''])), tags: Object.fromEntries((stack.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])) };
    },
    async getPipeline(name) { return (await clients.codepipeline.send(new GetPipelineCommand({ name }))).pipeline; },
    async getProjects(names) { return (await clients.codebuild.send(new BatchGetProjectsCommand({ names }))).projects ?? []; },
  };
}
