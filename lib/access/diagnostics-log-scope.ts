import type { OwnedStackSnapshot } from '../inventory/types.js';
import { IMPORT_ACTION, IMPORT_BUILD_PROJECT } from '../imports/pipeline-gate.js';

export interface DiagnosticsLogScope { accountId: string; region: string; logGroupNames: string[] }

export function validLogGroupName(value: unknown): value is string {
  return typeof value === 'string' && /^[.\-_/#A-Za-z0-9]{1,512}$/.test(value) && !value.startsWith('aws/');
}

/** Only an installed, owned control-plane stack can supply log-content grants. */
export function deriveOrganizationPipelineLogGroups(input: { stack: OwnedStackSnapshot | null;
  installationId: string; expectedAccountId: string; expectedRegion: string }): DiagnosticsLogScope {
  const { stack, installationId, expectedAccountId: accountId, expectedRegion: region } = input;
  if (!stack || stack.stackName !== 'OrganizationPipelineStack' ||
      !stack.stackId.startsWith(`arn:aws:cloudformation:${region}:${accountId}:stack/OrganizationPipelineStack/`) ||
      stack.tags['org-forge:installation'] !== installationId || !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.status)) {
    throw new Error('diagnostics pipeline log ownership is missing or unhealthy');
  }
  const resources = Object.entries(stack.template.Resources);
  const pipelines = resources.filter(([, r]) => r.Type === 'AWS::CodePipeline::Pipeline');
  if (pipelines.length !== 1 || pipelines[0][1].Properties?.Name !== 'OrgForgeOrganizationPipeline' ||
      stack.physicalIds[pipelines[0][0]] !== 'OrgForgeOrganizationPipeline') throw new Error('diagnostics pipeline identity is unproven');
  const projects = resources.filter(([, r]) => r.Type === 'AWS::CodeBuild::Project');
  const stages = pipelines[0][1].Properties?.Stages as { Actions?: { Name?: string; ActionTypeId?: { Provider?: string; Category?: string };
    Configuration?: { ProjectName?: string | { Ref?: string } } }[] }[] | undefined;
  const actions = Array.isArray(stages) ? stages.flatMap((stage) => stage.Actions ?? []) : [];
  const imports = actions.filter((action) => action.Name === IMPORT_ACTION && action.ActionTypeId?.Provider === 'CodeBuild' && action.ActionTypeId.Category === 'Build');
  const reference = imports[0]?.Configuration?.ProjectName;
  const excluded = projects.find(([id]) => (typeof reference === 'string' ? reference === stack.physicalIds[id] : reference?.Ref === id) &&
    stack.physicalIds[id] === IMPORT_BUILD_PROJECT)?.[0];
  if (imports.length && (imports.length !== 1 || !excluded)) throw new Error('import build log ownership is ambiguous');
  if (!projects.length) throw new Error('diagnostics pipeline has no owned build projects');
  const names = projects.filter(([id]) => id !== excluded).map(([id, resource]) => {
    const physical = stack.physicalIds[id];
    if (!physical || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,254}$/.test(physical)) throw new Error('diagnostics pipeline project physical ID is missing or invalid');
    const logs = resource.Properties?.LogsConfig;
    if (logs === undefined) return `/aws/codebuild/${physical}`;
    if (!logs || typeof logs !== 'object' || Array.isArray(logs) ||
        Object.keys(logs).some((k) => !['CloudWatchLogs', 'S3Logs'].includes(k))) throw new Error('unsupported pipeline log configuration');
    const cw = (logs as Record<string, unknown>).CloudWatchLogs;
    if (!cw || typeof cw !== 'object' || Array.isArray(cw)) throw new Error('pipeline logs require proven CloudWatch logging, not S3-only logs');
    const config = cw as Record<string, unknown>;
    if (config.Status !== 'ENABLED' || Object.keys(config).some((k) => !['Status', 'GroupName', 'StreamName'].includes(k))) {
      throw new Error('pipeline CloudWatch log configuration is disabled or unresolved');
    }
    if (config.GroupName !== undefined && !validLogGroupName(config.GroupName)) throw new Error('pipeline log group name is unresolved or invalid');
    return config.GroupName as string | undefined ?? `/aws/codebuild/${physical}`;
  });
  return { accountId, region, logGroupNames: [...new Set(names)].sort() };
}
