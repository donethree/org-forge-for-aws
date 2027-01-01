import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parsePipelineArgs } from './support/arguments.js';
import { inspectPipeline, formatPipelineReport, type PipelineInspectionDeps } from './support/pipeline-inspection.js';
import { pipelineRuntime } from './support/pipeline-runtime.js';
import { localAwsFiles } from './support/native-discovery.js';
import { parseHelperConfig as validateOrganizationConfig } from './support/organization-model.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { readExecutionLogs, formatLogReport } from './support/pipeline-logs.js';

export const PIPELINE_HELP = `usage: pnpm pipeline status|logs --org [--execution <id>]
       pnpm pipeline status|logs --project <key> --pipeline <name> [--execution <id>]
       logs also accepts --action <name|stage/name> and --limit <1..20000> (default 200)
Automatically uses the target account's diagnostics SSO profile. Read-only; no admin fallback.
Without --execution, prints the newest execution ID/revision. Logs exclude runtime applications.`;

export async function runPipeline(raw: string[], deps?: PipelineInspectionDeps): Promise<void> {
  const args = parsePipelineArgs(raw);
  if (args.help) { console.log(PIPELINE_HELP); return; }
  const runtime = deps ?? pipelineRuntime(validateOrganizationConfig(await loadOrganizationConfig()), localAwsFiles());
  const report = await inspectPipeline(args, runtime);
  console.log(formatPipelineReport(report));
  if (args.command === 'logs' && report.execution) {
    if (!runtime.logs) throw new Error('pipeline log reader is not configured');
    const logs = await readExecutionLogs(report.location, report.execution.pipelineExecutionId!, report.actions, runtime.logs, args);
    console.log(formatLogReport(logs));
    if (logs.errors.length) throw new Error('Some selected build/deployment logs could not be retrieved; output is partial. No credential fallback attempted.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runPipeline(process.argv.slice(2)).catch((error) => { console.error(error instanceof Error ? error.message : 'pipeline inspection failed'); process.exitCode = 1; });
}
