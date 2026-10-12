export interface HandoffCodePipeline {
  startExecution(pipelineName: string): Promise<{ executionId: string }>;
  getExecution(pipelineName: string, executionId: string): Promise<{ status: string }>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Start the pipeline and poll bounded until it succeeds. Names pipeline+execution on failure. */
export async function verifyPipelineHandoff(
  deps: { codepipeline: HandoffCodePipeline },
  input: { pipelineName: string; timeoutMs?: number; pollMs?: number },
): Promise<void> {
  const { pipelineName, timeoutMs = 600_000, pollMs = 15_000 } = input;
  const { executionId } = await deps.codepipeline.startExecution(pipelineName);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { status } = await deps.codepipeline.getExecution(pipelineName, executionId);
    if (status === 'Succeeded') return;
    if (status === 'Failed' || status === 'Stopped' || status === 'Superseded') {
      throw new Error(`pipeline ${pipelineName} execution ${executionId} ended with status ${status}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`pipeline ${pipelineName} execution ${executionId} timed out after ${timeoutMs}ms`);
    }
    await sleep(pollMs);
  }
}
