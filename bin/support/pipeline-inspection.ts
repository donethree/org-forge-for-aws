import type { ActionExecutionDetail, ListActionExecutionsOutput, ListPipelineExecutionsOutput, PipelineExecution } from '@aws-sdk/client-codepipeline';
import type { HelperConfig as OrganizationConfig } from './organization-model.js';
import type { InventorySnapshot } from '../../lib/inventory/types.js';
import { selectHelperAccounts as selectActiveAccounts } from './organization-model.js';
import { resolveHelperProjectPipeline as resolveProjectPipeline, type HelperPipelineLocation } from './pipeline-discovery.js';
import type { PipelineArgs } from './arguments.js';
import type { PipelineLogReader } from './pipeline-logs.js';

export type PipelineLocation = HelperPipelineLocation;
export interface PipelineInspectionDeps {
  logs?: PipelineLogReader;
  config: OrganizationConfig;
  inventory(): Promise<InventorySnapshot>;
  verify(location: PipelineLocation): Promise<void>;
  listExecutions(location: PipelineLocation, token?: string): Promise<ListPipelineExecutionsOutput>;
  getExecution(location: PipelineLocation, id: string): Promise<PipelineExecution | undefined>;
  listActions(location: PipelineLocation, id: string, token?: string): Promise<ListActionExecutionsOutput>;
}
export interface PipelineReport { location: PipelineLocation; execution?: PipelineExecution; actions: ActionExecutionDetail[]; notes?: string[] }

export function resolvePipelineLocation(config: OrganizationConfig, inventory: InventorySnapshot, args: PipelineArgs): PipelineLocation {
  if (!config.identity.permissions.diagnostics.enabled) throw new Error('diagnostics is disabled; enable it through the organization pipeline first');
  if (args.scope.project) return resolveProjectPipeline(config, inventory, args.scope.project, args.pipeline!);
  const infra = selectActiveAccounts(config, inventory, 'inspect').find((a) => a.key === 'foundation/org-infra');
  if (!infra) throw new Error('native org-infra account is not installed/active');
  return { installationId: inventory.manifest.installation.installationId, name: 'OrgForgeOrganizationPipeline', stackName: 'OrganizationPipelineStack',
    accountId: infra.accountId, region: inventory.manifest.installation.homeRegion, profile: 'org-infra-debug' };
}

export async function collectPages<T>(load: (token?: string) => Promise<{ items: T[]; token?: string }>): Promise<T[]> {
  const result: T[] = []; const seen = new Set<string>(); let token: string | undefined;
  do {
    const page = await load(token); result.push(...page.items); token = page.token;
    if (token && (seen.has(token) || seen.size >= 1000)) throw new Error('repeated/excessive service pagination; refusing incomplete results');
    if (token) seen.add(token);
  } while (token);
  return result;
}

export async function inspectPipeline(args: PipelineArgs, deps: PipelineInspectionDeps): Promise<PipelineReport> {
  const inventory = await deps.inventory(); const location = resolvePipelineLocation(deps.config, inventory, args);
  await deps.verify(location);
  let id = args.execution;
  if (!id) {
    const summaries = await collectPages(async (token) => { const page = await deps.listExecutions(location, token); return { items: page.pipelineExecutionSummaries ?? [], token: page.nextToken }; });
    for (const summary of summaries) if (!summary.pipelineExecutionId || !summary.startTime || !Number.isFinite(summary.startTime.getTime())) throw new Error('incomplete pipeline execution summary');
    summaries.sort((a, b) => b.startTime!.getTime() - a.startTime!.getTime()); id = summaries[0]?.pipelineExecutionId;
  }
  const notes = (inventory as { notices?: string[] }).notices;
  if (!id) return { location, actions: [], notes };
  const execution = await deps.getExecution(location, id);
  if (!execution || execution.pipelineExecutionId !== id || execution.pipelineName !== location.name || !execution.status) throw new Error('pipeline execution identity/status is missing or mismatched');
  const actions = await collectPages(async (token) => { const page = await deps.listActions(location, id!, token); return { items: page.actionExecutionDetails ?? [], token: page.nextToken }; });
  if (actions.some((action) => action.pipelineExecutionId !== id || !action.stageName || !action.actionName || !action.status)) throw new Error('action history is incomplete or belongs to a different execution');
  return { location, execution, actions, notes };
}

export function terminalText(value: string): string {
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (s) => `\\x${s.charCodeAt(0).toString(16).padStart(2, '0')}`);
}
export function formatPipelineReport(report: PipelineReport): string {
  const { location, execution } = report;
  const lines = [`${location.projectKey ?? 'organization'} / ${location.name}`, `Profile: ${location.profile} | Account: ${location.accountId} | Region: ${location.region}`];
  lines.push(...(report.notes ?? []));
  if (!execution) return lines.concat('No pipeline executions found.').join('\n');
  lines.push(`Execution: ${execution.pipelineExecutionId} | Status: ${execution.status}`);
  for (const revision of execution.artifactRevisions ?? []) lines.push(`Revision ${revision.name ?? 'source'}: ${revision.revisionId ?? '(not reported)'}`);
  for (const action of report.actions) {
    const approval = action.input?.actionTypeId?.category === 'Approval' && action.status === 'InProgress' ? ' [waiting for approval]' : '';
    lines.push(`${action.stageName}/${action.actionName}: ${action.status}${approval}${action.startTime ? ` | ${action.startTime.toISOString()}` : ''}`);
    const failure = action.output?.executionResult?.errorDetails;
    if (failure) lines.push(`  ${failure.code ?? 'Error'}: ${failure.message ?? '(no message)'}`);
  }
  return terminalText(lines.join('\n'));
}
