import { GetPipelineCommand, GetPipelineExecutionCommand, GetPipelineStateCommand, StartPipelineExecutionCommand, type CodePipelineClient } from '@aws-sdk/client-codepipeline';
import type { BootstrapOutcome } from './outcome.js';

export interface HandoffCodePipeline {
  startExecution(pipelineName: string): Promise<{ executionId: string }>;
  getExecution(pipelineName: string, executionId: string): Promise<{ status: string; approvalPending?: boolean }>;
  pendingApproval?(pipelineName: string): Promise<string | null>;
}

/** Read actual approval action coordinates; never guess a stage name or reuse another execution's token. */
export function createHandoffClient(client: CodePipelineClient): HandoffCodePipeline {
  const readExecution = async (pipelineName: string, executionId: string) => {
    const out = (await client.send(new GetPipelineExecutionCommand({ pipelineName, pipelineExecutionId: executionId }))).pipelineExecution;
    if (!out || out.pipelineName !== pipelineName || out.pipelineExecutionId !== executionId || !out.status) throw new Error('pipeline execution response differs from the requested native coordinates');
    return out.status;
  };
  const pendingIds = async (name: string) => {
    const pipeline = (await client.send(new GetPipelineCommand({ name }))).pipeline;
    const state = await client.send(new GetPipelineStateCommand({ name }));
    if (pipeline?.name !== name || state.pipelineName !== name) throw new Error('pipeline approval inspection identity mismatch');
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
    async startExecution(name) {
      const executionId = (await client.send(new StartPipelineExecutionCommand({ name }))).pipelineExecutionId;
      if (!executionId) throw new Error('pipeline start returned no execution ID'); return { executionId };
    },
    async getExecution(name, executionId) {
      const status = await readExecution(name, executionId);
      return { status, approvalPending: status === 'InProgress' && (await pendingIds(name)).has(executionId) };
    },
    async pendingApproval(name) {
      const ids = await pendingIds(name);
      if (ids.size > 1) throw new Error('multiple pipeline executions need approval: inspect concurrency before bootstrap');
      const id = [...ids][0];
      return id && await readExecution(name, id) === 'InProgress' ? id : null;
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const awaitingApproval = (name: string, id: string): BootstrapOutcome => ({ status: 'awaiting-approval',
  pending: [`Pipeline ${name} execution ${id} awaits human approval in org-infra; use authorized administrator/approver credentials, then rerun bootstrap.`] });

/** Bounded native handoff; waiting for a human is a resumable incomplete outcome, never verification OK. */
export async function verifyPipelineHandoff(deps: { codepipeline: HandoffCodePipeline }, input: {
  pipelineName: string; timeoutMs?: number; pollMs?: number;
}): Promise<BootstrapOutcome> {
  const { pipelineName, timeoutMs = 600_000, pollMs = 15_000 } = input;
  const paused = await deps.codepipeline.pendingApproval?.(pipelineName);
  if (paused) return awaitingApproval(pipelineName, paused);
  const { executionId } = await deps.codepipeline.startExecution(pipelineName);
  if (!executionId) throw new Error('pipeline handoff has no execution ID');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { status, approvalPending } = await deps.codepipeline.getExecution(pipelineName, executionId);
    if (status === 'Succeeded') return { status: 'control-plane-installed', pending: [] };
    if (status === 'InProgress' && approvalPending) return awaitingApproval(pipelineName, executionId);
    if (!['InProgress', 'Stopping'].includes(status)) throw new Error(`pipeline ${pipelineName} execution ${executionId} ended with status ${status || 'unknown'}`);
    if (Date.now() >= deadline) throw new Error(`pipeline ${pipelineName} execution ${executionId} timed out after ${timeoutMs}ms; inspect the native execution before retrying`);
    await sleep(pollMs);
  }
}
