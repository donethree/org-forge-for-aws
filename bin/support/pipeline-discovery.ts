import type { PipelineDeclaration } from '@aws-sdk/client-codepipeline';
import type { Project } from '@aws-sdk/client-codebuild';
import type { InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { isInspectableStackStatus, selectHelperAccounts, type HelperConfig } from './organization-model.js';

export interface HelperPipelineLocation { installationId: string; projectKey?: string; name: string; stackName: string; accountId: string; region: string; profile: string }
export interface HelperPipelineScope { accountId: string; region: string; logGroupNames: string[]; projects: string[] }
export interface HelperPipelineReader { readStack(name: string): Promise<OwnedStackSnapshot | null>; getPipeline(name: string): Promise<PipelineDeclaration | undefined>; getProjects(names: string[]): Promise<Project[]> }
export function validHelperLogGroup(value: unknown): value is string { return typeof value === 'string' && /^[.\-_/#A-Za-z0-9]{1,512}$/.test(value) && !value.startsWith('aws/'); }

export function resolveHelperProjectPipeline(config: HelperConfig, inventory: InventorySnapshot, projectKey: string, name: string): HelperPipelineLocation {
  const project = config.projects.find((p) => p.key === projectKey); const registered = project?.pipelineDiagnostics?.pipelines.filter((p) => p.name === name);
  if (!project || registered?.length !== 1) throw new Error(`register pipeline ${name} in project ${projectKey} pipelineDiagnostics first`);
  const registration = registered[0]; const accounts = selectHelperAccounts(config, inventory, 'inspect');
  const env = registration.account && registration.account !== 'source' ? registration.account.environment : undefined;
  const account = accounts.find((a) => env ? a.projectKey === projectKey && a.envKey === env : a.key === 'foundation/source');
  const region = registration.region ?? config.homeRegion;
  const regions = new Set([config.homeRegion, ...accounts.filter((a) => a.projectKey === projectKey).flatMap((a) => a.regions)]);
  if (!account || !regions.has(region) || env && !account.regions.includes(region)) throw new Error('project pipeline account/region is not active');
  return { installationId: inventory.manifest.installation.installationId, projectKey, name, stackName: registration.stackName, accountId: account.accountId, region, profile: env ? `${projectKey}-${env}-debug` : 'source-debug' };
}

/** Local inspection proof only: never builds policy, changes ownership, or imports
 * the deployment-side discovery implementation. Installed IAM remains authority. */
export async function discoverHelperPipeline(location: HelperPipelineLocation, reader: HelperPipelineReader): Promise<HelperPipelineScope> {
  const prefix = `arn:aws:cloudformation:${location.region}:${location.accountId}:stack/`;
  const builds = new Map<string, Record<string, unknown> | undefined>(); const groups = new Set<string>(); const visited = new Set<string>(); let pipelineCount = 0;
  async function visit(name: string, root = false): Promise<void> {
    const stack = await reader.readStack(name);
    if (!stack || !stack.stackId.startsWith(prefix) || !isInspectableStackStatus(stack.status) ||
        (root ? stack.stackName !== location.stackName || !stack.stackId.startsWith(`${prefix}${location.stackName}/`) : stack.stackId !== name)) throw new Error('pipeline installed stack identity/status is unproven');
    if (visited.has(stack.stackId) || visited.size >= 100) throw new Error('cyclic/excessive nested pipeline stacks'); visited.add(stack.stackId);
    if ((!location.projectKey && stack.tags['org-forge:installation'] !== location.installationId) ||
        stack.tags['org-forge:installation'] && stack.tags['org-forge:installation'] !== location.installationId ||
        location.projectKey && stack.tags['org-forge:project'] && stack.tags['org-forge:project'] !== location.projectKey) throw new Error('pipeline ownership tags disagree');
    for (const [id, resource] of Object.entries(stack.template.Resources)) {
      const physical = stack.physicalIds[id];
      if (resource.Type === 'AWS::CodePipeline::Pipeline' && physical === location.name) pipelineCount++;
      if (resource.Type === 'AWS::CodeBuild::Project' && physical) builds.set(physical, resource.Properties);
      if (resource.Type === 'AWS::Logs::LogGroup' && physical) groups.add(physical);
      if (resource.Type === 'AWS::CloudFormation::Stack') { if (!physical?.startsWith(prefix)) throw new Error('unproven nested stack'); await visit(physical); }
    }
  }
  await visit(location.stackName, true);
  const pipeline = await reader.getPipeline(location.name);
  if (pipelineCount !== 1 || pipeline?.name !== location.name) throw new Error('pipeline physical identity is unproven');
  const names = new Set<string>();
  for (const action of pipeline.stages?.flatMap((s) => s.actions ?? []) ?? []) {
    if (action.actionTypeId?.provider !== 'CodeBuild' || action.actionTypeId.owner !== 'AWS') continue;
    if (action.region && action.region !== location.region || action.roleArn && action.roleArn.split(':')[4] !== location.accountId) throw new Error('remote CodeBuild actions are unsupported');
    const name = action.configuration?.ProjectName;
    if (!name || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/.test(name) || !builds.has(name)) throw new Error('pipeline build does not belong to its stack lineage');
    names.add(name);
  }
  const projects = [...names].sort(); const logGroupNames = new Set<string>();
  for (let offset = 0; offset < projects.length; offset += 100) {
    const requested = projects.slice(offset, offset + 100); const actual = await reader.getProjects(requested);
    if (actual.length !== requested.length || new Set(actual.map((p) => p.name)).size !== requested.length) throw new Error('incomplete pipeline build metadata');
    for (const project of actual) {
      if (!project.name || !requested.includes(project.name) || project.arn !== `arn:aws:codebuild:${location.region}:${location.accountId}:project/${project.name}`) throw new Error('build identity/log configuration is unproven');
      const templateLogs = builds.get(project.name)?.LogsConfig as { CloudWatchLogs?: { GroupName?: unknown; Status?: unknown } } | undefined;
      const cw = project.logsConfig?.cloudWatchLogs;
      // Legacy organization projects can omit LogsConfig in both native sources.
      // Match the deployment's default-group scope, never an arbitrary/project log
      // group. Runtime still intersects installed grants and checks the real build.
      const organizationDefaults = !location.projectKey && templateLogs === undefined &&
        (project.logsConfig === undefined || Object.keys(project.logsConfig).length === 0);
      if (cw?.status !== 'ENABLED' && !organizationDefaults) throw new Error('build identity/log configuration is unproven');
      const group = cw?.groupName ?? `/aws/codebuild/${project.name}`;
      const ownedCustom = groups.has(group) || !location.projectKey && templateLogs?.CloudWatchLogs?.GroupName === group && templateLogs.CloudWatchLogs.Status === 'ENABLED';
      if (!validHelperLogGroup(group) || /^\/aws\/(lambda|ecs|apigateway)\//.test(group) || group !== `/aws/codebuild/${project.name}` && !ownedCustom) throw new Error('build log group is outside proven pipeline scope');
      logGroupNames.add(group);
    }
  }
  return { accountId: location.accountId, region: location.region, projects, logGroupNames: [...logGroupNames].sort() };
}

export function diagnosticsPermissionSetArn(owner: OwnedStackSnapshot): string {
  const resources = Object.entries(owner.template.Resources).filter(([, r]) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === 'OrgForgeDiagnostics');
  if (resources.length !== 1) throw new Error('diagnostics permission-set resource is missing or ambiguous');
  const [id, resource] = resources[0];
  const bindings = Object.entries(owner.template.Outputs ?? {}).filter(([, value]) => {
    const attribute = (value as { Value?: { 'Fn::GetAtt'?: unknown } })?.Value?.['Fn::GetAtt'];
    return Array.isArray(attribute) && attribute.length === 2 && attribute[0] === id && attribute[1] === 'PermissionSetArn';
  });
  const arn = bindings.length === 1 ? owner.outputs[bindings[0][0]] : undefined;
  const match = /^arn:aws:sso:::permissionSet\/(ssoins-[a-f0-9]{16})\/ps-[a-f0-9]{16}$/.exec(arn ?? '');
  if (!match || resource.Properties?.InstanceArn !== `arn:aws:sso:::instance/${match[1]}`) throw new Error('diagnostics permission-set output identity is unproven');
  return arn!;
}
