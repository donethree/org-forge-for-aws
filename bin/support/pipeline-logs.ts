import type { ActionExecutionDetail } from '@aws-sdk/client-codepipeline';
import type { Build, BuildBatch } from '@aws-sdk/client-codebuild';
import type { GetLogEventsResponse, OutputLogEvent } from '@aws-sdk/client-cloudwatch-logs';
import type { HelperPipelineScope as ProvenPipelineLogs } from './pipeline-discovery.js';
import type { PipelineLocation } from './pipeline-inspection.js';
import { terminalText } from './pipeline-inspection.js';

export interface PipelineLogReader {
  scope(location: PipelineLocation): Promise<ProvenPipelineLogs>;
  builds(location: PipelineLocation, ids: string[]): Promise<Build[]>;
  batches(location: PipelineLocation, ids: string[]): Promise<BuildBatch[]>;
  events(location: PipelineLocation, group: string, stream: string, token: string | undefined, limit: number): Promise<GetLogEventsResponse>;
}
export interface LogReport {
  streams: { stage: string; action: string; buildId: string; group: string; stream: string; batchGroup?: string; attempt?: 'current' | 'prior'; events: OutputLogEvent[] }[];
  notes: string[]; errors: string[]; truncated: boolean;
}

export async function readExecutionLogs(location: PipelineLocation, execution: string, actions: ActionExecutionDetail[], reader: PipelineLogReader,
  options: { limit: number; action?: string }): Promise<LogReport> {
  if (actions.some((a) => a.pipelineExecutionId !== execution)) throw new Error('log actions belong to another pipeline execution');
  let selected = actions;
  if (options.action) {
    selected = actions.filter((a) => a.actionName === options.action || `${a.stageName}/${a.actionName}` === options.action);
    if (!selected.length) throw new Error(`action not found; choose ${[...new Set(actions.map((a) => `${a.stageName}/${a.actionName}`))].join(', ')}`);
    if (new Set(selected.map((a) => `${a.stageName}/${a.actionName}`)).size !== 1) throw new Error('ambiguous action name; use stage/action');
  }
  const scope = await reader.scope(location);
  if (scope.accountId !== location.accountId || scope.region !== location.region) throw new Error('log scope account/region mismatch');
  const report: LogReport = { streams: [], notes: [], errors: [], truncated: false }; let remaining = options.limit;
  const seenBuilds = new Set<string>();
  function buildId(value: string, type: 'build' | 'build-batch'): string {
    const prefix = `arn:aws:codebuild:${location.region}:${location.accountId}:${type}/`;
    const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,254}):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(id);
    if (!match || !scope.projects.includes(match[1])) throw new Error('build account/region/project identity is outside registered pipeline scope');
    return id;
  }
  for (const action of selected) {
    if (!remaining) { report.truncated = true; break; }
    const label = `${action.stageName}/${action.actionName}`;
    if (action.input?.actionTypeId?.provider !== 'CodeBuild' || action.input.actionTypeId.owner !== 'AWS') {
      report.notes.push(`${label}: metadata only; no CodeBuild log stream for this provider.`); continue;
    }
    const config = action.input.resolvedConfiguration ?? action.input.configuration ?? {};
    const external = action.output?.executionResult?.externalExecutionId;
    if (!external) { report.notes.push(`${label}: build pending/not started; no execution log ID published.`); continue; }
    try {
      if (action.input.region && action.input.region !== location.region || action.input.roleArn && action.input.roleArn.split(':')[4] !== location.accountId || !scope.projects.includes(config.ProjectName)) throw new Error('remote/unregistered build action identity');
      const batch = config.BatchEnabled === 'true' || external.includes(':build-batch/');
      const id = buildId(external, batch ? 'build-batch' : 'build');
      if (id.split(':')[0] !== config.ProjectName) throw new Error('action and build project identities disagree');
      let ids = [id]; let batchArn: string | undefined;
      const attempts = new Map<string, { batchGroup: string; attempt: 'current' | 'prior' }>();
      if (batch) {
        const batches = await reader.batches(location, [id]); const parent = batches[0];
        batchArn = `arn:aws:codebuild:${location.region}:${location.accountId}:build-batch/${id}`;
        if (batches.length !== 1 || parent.id !== id || parent.arn !== batchArn || parent.projectName !== config.ProjectName || parent.initiator !== `codepipeline/${location.name}`) throw new Error('batch build identity does not match selected pipeline action');
        for (const [index, group] of (parent.buildGroups ?? []).entries()) {
          const batchGroup = group.identifier ?? `group-${index + 1}`;
          if (!group.currentBuildSummary?.arn) report.notes.push(`${label} / ${batchGroup}: current child pending/not yet published; batch output is incomplete.`);
          const entries = [
            ...(group.currentBuildSummary?.arn ? [{ summary: group.currentBuildSummary, attempt: 'current' as const }] : []),
            ...(group.priorBuildSummaryList ?? []).map((summary) => ({ summary, attempt: 'prior' as const })),
          ];
          for (const entry of entries) {
            if (!entry.summary.arn) { report.notes.push(`${label} / ${batchGroup}: prior attempt metadata is incomplete.`); continue; }
            const child = buildId(entry.summary.arn, 'build');
            if (!attempts.has(child)) attempts.set(child, { batchGroup, attempt: entry.attempt });
          }
        }
        ids = [...attempts.keys()];
        if (!ids.length) { report.notes.push(`${label}: batch child builds are pending/not yet published.`); continue; }
      }
      for (let offset = 0; offset < ids.length && remaining; offset += 100) {
        const requested = ids.slice(offset, offset + 100); const builds = await reader.builds(location, requested);
        if (builds.length !== requested.length || new Set(builds.map((b) => b.id)).size !== requested.length) throw new Error('incomplete selected build metadata');
        for (const build of builds) {
          if (!remaining) { report.truncated = true; break; }
          if (!build.id || !requested.includes(build.id) || build.arn !== `arn:aws:codebuild:${location.region}:${location.accountId}:build/${build.id}` ||
              build.projectName !== config.ProjectName || buildId(build.id, 'build').split(':')[0] !== config.ProjectName ||
              (!batch && build.initiator !== `codepipeline/${location.name}`) || batch && build.buildBatchArn && build.buildBatchArn !== batchArn) throw new Error('build identity/account does not match selected pipeline action');
          if (seenBuilds.has(build.id)) continue; seenBuilds.add(build.id);
          const group = build.logs?.groupName; const stream = build.logs?.streamName;
          if (!stream || !group) { report.notes.push(`${label} / ${build.id}: no CloudWatch stream published${build.buildStatus === 'IN_PROGRESS' ? ' yet (pending)' : ''}.`); continue; }
          if (!scope.logGroupNames.includes(group) || /[\x00-\x1f\x7f]/.test(stream)) throw new Error('build log group/stream is outside deployed diagnostics scope; refresh reviewed pipeline log grants');
          const output = { stage: action.stageName!, action: action.actionName!, buildId: build.id, group, stream, ...attempts.get(build.id), events: [] as OutputLogEvent[] };
          report.streams.push(output);
          const tokens = new Set<string>(); let token: string | undefined; let pages = 0;
          do {
            if (++pages > 1000) throw new Error('excessive CloudWatch pagination; output incomplete');
            const page = await reader.events(location, group, stream, token, Math.min(10_000, remaining));
            const events = page.events ?? []; output.events.push(...events.slice(0, remaining)); remaining -= Math.min(events.length, remaining);
            const next = page.nextForwardToken;
            if (!remaining) { report.truncated = true; break; }
            if (!next || next === token) break; // CloudWatch repeats its forward token at EOF.
            if (tokens.has(next)) throw new Error('cyclic CloudWatch pagination; output incomplete');
            tokens.add(next); token = next;
          } while (remaining);
        }
      }
    } catch (error) { report.errors.push(`${label}: ${error instanceof Error ? error.message : 'log read failed'}`); }
  }
  return report;
}

export function formatLogReport(report: LogReport): string {
  const lines: string[] = [];
  for (const stream of report.streams) {
    lines.push(`\n${stream.stage}/${stream.action} | Build: ${stream.buildId}${stream.batchGroup ? ` | Batch group: ${stream.batchGroup} (${stream.attempt})` : ''}\n${stream.group} / ${stream.stream}`);
    for (const event of stream.events) lines.push(`${event.timestamp !== undefined && Number.isFinite(event.timestamp) ? new Date(event.timestamp).toISOString() : '(no timestamp)'} ${event.message ?? ''}`);
  }
  lines.push(...report.notes, ...report.errors.map((s) => `ERROR: ${s}`));
  if (report.truncated) lines.push('Event limit reached; output is truncated. Increase --limit or select --action.');
  if (!lines.length) lines.push('No build/deployment log streams published for the selected actions.');
  return terminalText(lines.join('\n'));
}
