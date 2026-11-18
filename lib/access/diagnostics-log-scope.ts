import type { OwnedStackSnapshot } from '../inventory/types.js';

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
  if (!projects.length) throw new Error('diagnostics pipeline has no owned build projects');
  const names = projects.map(([id, resource]) => {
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
