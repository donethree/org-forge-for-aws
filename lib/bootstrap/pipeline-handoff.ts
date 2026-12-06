import { GetPipelineCommand, GetPipelineExecutionCommand, GetPipelineStateCommand, ListPipelineExecutionsCommand, type CodePipelineClient } from '@aws-sdk/client-codepipeline';
import type { BootstrapOutcome } from './outcome.js';

export interface HandoffCodePipeline {
  findExecution(pipelineName: string, revisionId: string, exclude?: ReadonlySet<string>): Promise<string | null>;
  getExecution(pipelineName: string, executionId: string): Promise<{ status: string; revisionId?: string; approvalPending?: boolean;
    pipelineVersion?: number; currentPipelineVersion?: number }>;
}

const validVersion = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n > 0;

/** Read actual approval action coordinates; never guess a stage name or reuse another execution's token. */
export function createHandoffClient(client: CodePipelineClient): HandoffCodePipeline {
  const readSource = async (name: string) => {
    const pipeline = (await client.send(new GetPipelineCommand({ name }))).pipeline;
    if (pipeline?.name !== name) throw new Error('pipeline source inspection identity mismatch');
    const sources = pipeline.stages?.flatMap((s) => s.actions ?? []).filter((a) => a.actionTypeId?.category === 'Source') ?? [];
    const source = sources[0]; const artifact = source?.outputArtifacts?.[0]?.name;
    if (sources.length !== 1 || source.actionTypeId?.provider !== 'CodeCommit' || !source.name ||
        source.configuration?.RepositoryName !== 'organization' || source.configuration?.BranchName !== 'main' ||
        source.outputArtifacts?.length !== 1 || !artifact) throw new Error('handoff requires the exact organization/main CodeCommit source and output artifact');
    return { pipeline, source, artifact };
  };
  const pendingIds = async (name: string, pipeline: Awaited<ReturnType<typeof readSource>>['pipeline']) => {
    const state = await client.send(new GetPipelineStateCommand({ name }));
    if (state.pipelineName !== name) throw new Error('pipeline approval inspection identity mismatch');
    const ids = new Set<string>();
    for (const stage of pipeline.stages ?? []) {
      const native = state.stageStates?.find((s) => s.stageName === stage.name);
      for (const action of stage.actions ?? []) if (action.actionTypeId?.category === 'Approval') {
        const execution = native?.actionStates?.find((a) => a.actionName === action.name)?.latestExecution;
        if (execution?.status === 'InProgress' && execution.token) {
          if (!native?.latestExecution?.pipelineExecutionId) throw new Error('approval action has no verified pipeline execution binding');
          ids.add(native.latestExecution.pipelineExecutionId);
        }
      }
    }
    return ids;
  };
  return {
    async findExecution(name, revisionId, exclude) {
      const { source } = await readSource(name);
      const seen = new Set<string>(); let nextToken: string | undefined;
      do {
        const page = await client.send(new ListPipelineExecutionsCommand({ pipelineName: name, maxResults: 100, ...(nextToken ? { nextToken } : {}) }));
        for (const execution of page.pipelineExecutionSummaries ?? []) {
          if (execution.pipelineExecutionId && exclude?.has(execution.pipelineExecutionId)) continue;
          const revisions = execution.sourceRevisions?.filter((r) => r.actionName === source.name) ?? [];
          if (revisions.length > 1) throw new Error('ambiguous native source revision in pipeline history');
          if (revisions[0]?.revisionId === revisionId) {
            if (!execution.pipelineExecutionId) throw new Error('matching pipeline execution has no native ID');
            return execution.pipelineExecutionId;
          }
        }
        nextToken = page.nextToken;
        if (nextToken && seen.has(nextToken)) throw new Error('pipeline execution pagination repeated a token');
        if (nextToken) seen.add(nextToken);
      } while (nextToken);
      return null;
    },
    async getExecution(name, executionId) {
      const { pipeline, artifact } = await readSource(name);
      const out = (await client.send(new GetPipelineExecutionCommand({ pipelineName: name, pipelineExecutionId: executionId }))).pipelineExecution;
      if (!out || out.pipelineName !== name || out.pipelineExecutionId !== executionId || !out.status) throw new Error('pipeline execution response differs from the requested native coordinates');
      const revisions = out.artifactRevisions?.filter((r) => r.name === artifact) ?? [];
      if (revisions.length > 1) throw new Error('ambiguous native source artifact revision');
      return { status: out.status, revisionId: revisions[0]?.revisionId,
        ...(out.pipelineVersion === undefined ? {} : { pipelineVersion: out.pipelineVersion }),
        ...(pipeline.version === undefined ? {} : { currentPipelineVersion: pipeline.version }),
        approvalPending: out.status === 'InProgress' && (await pendingIds(name, pipeline)).has(executionId) };
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const awaitingApproval = (name: string, id: string): BootstrapOutcome => ({ status: 'awaiting-approval',
  pending: [`Pipeline ${name} execution ${id} awaits human approval in org-infra; use authorized administrator/approver credentials, then rerun bootstrap.`] });

/** Observe automatic native work; never queue a second run to find an approval. */
export async function verifyPipelineHandoff(deps: { codepipeline: HandoffCodePipeline }, input: {
  pipelineName: string; revisionId: string; timeoutMs?: number; pollMs?: number;
}): Promise<BootstrapOutcome> {
  const { pipelineName, revisionId, timeoutMs = 600_000, pollMs = 15_000 } = input;
  if (!/^[a-f0-9]{40}$/i.test(revisionId ?? '')) throw new Error('pipeline handoff requires the exact seeded Git revision');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || !Number.isFinite(pollMs) || pollMs < 0) throw new Error('invalid bounded pipeline observation settings');
  const deadline = Date.now() + timeoutMs;
  let executionId: string | null = null;
  const excluded = new Set<string>();
  for (;;) {
    executionId ??= await deps.codepipeline.findExecution(pipelineName, revisionId, excluded);
    if (executionId) {
      const { status, revisionId: actual, approvalPending, pipelineVersion, currentPipelineVersion } = await deps.codepipeline.getExecution(pipelineName, executionId);
      if (actual && actual !== revisionId) throw new Error(`pipeline ${pipelineName} execution ${executionId} source revision differs from the seeded revision`);
      if (!validVersion(pipelineVersion) || !validVersion(currentPipelineVersion) || pipelineVersion > currentPipelineVersion) {
        throw new Error(`pipeline ${pipelineName} execution ${executionId} has no verified pipeline version`);
      }
      if (actual === revisionId && pipelineVersion < currentPipelineVersion) {
        // A rerun may see an older success or approval before the native restart is visible.
        excluded.add(executionId);
        executionId = null;
      } else {
        if (status === 'Succeeded') {
          if (actual !== revisionId) throw new Error('successful pipeline execution has no verified source revision');
          return { status: 'control-plane-installed', pending: [] };
        }
        if (status === 'InProgress' && actual === revisionId && approvalPending) return awaitingApproval(pipelineName, executionId);
        if (!['InProgress', 'Stopping'].includes(status)) throw new Error(`pipeline ${pipelineName} execution ${executionId} ended with status ${status || 'unknown'}`);
      }
    }
    if (Date.now() >= deadline) throw new Error(`pipeline ${pipelineName} source revision ${revisionId}${executionId ? ` execution ${executionId}` : ' has no visible matching execution'} timed out after ${timeoutMs}ms; inspect the source trigger/native execution before retrying`);
    await sleep(pollMs);
  }
}
