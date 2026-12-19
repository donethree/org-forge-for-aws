import { expect, test, vi } from 'vitest';
import type { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createHandoffClient, verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import { runApprovedReconcile } from '../lib/project-access/reconcile-build.js';

const revisionId = 'a'.repeat(40);
const input = { pipelineName: 'OrgPipe', revisionId, timeoutMs: 50, pollMs: 0 };
const current = { pipelineVersion: 4, currentPipelineVersion: 4 };

test('the publisher build passes the checked source revision separately to foundation before publication', async () => {
  const order: unknown[] = [];
  await runApprovedReconcile({ ORG_FORGE_ACCESS_REVISION: revisionId, CODEBUILD_RESOLVED_SOURCE_VERSION: revisionId }, {
    async foundation(env, revision) { order.push(['foundation', revision, env.ORG_FORGE_ACCESS_HANDOFF]); },
    async publish(path, revision) { order.push(['publish', revision, path]); },
  });
  expect(order).toEqual([['foundation', revisionId, expect.any(String)], ['publish', revisionId, (order[0] as string[])[2]]]);
});

test.each([undefined, 'b'.repeat(40), 'a'.repeat(39), 'A'.repeat(40)])('invalid approval %s never reaches foundation or publication', async (source) => {
  const foundation = vi.fn(); const publish = vi.fn();
  await expect(runApprovedReconcile({ ORG_FORGE_ACCESS_REVISION: source, CODEBUILD_RESOLVED_SOURCE_VERSION: revisionId },
    { foundation, publish })).rejects.toThrow(/approved source revision/);
  expect(foundation).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test('adopts the automatic pre-approval execution instead of starting a duplicate', async () => {
  const codepipeline = { findExecution: vi.fn(async () => 'automatic'), startExecution: vi.fn(async () => ({ executionId: 'duplicate' })),
    getExecution: vi.fn().mockResolvedValueOnce({ ...current, status: 'InProgress', revisionId }).mockResolvedValueOnce({ ...current, status: 'Succeeded', revisionId }) };
  await expect(verifyPipelineHandoff({ codepipeline }, input)).resolves.toEqual({ status: 'control-plane-installed', pending: [] });
  expect(codepipeline.startExecution).not.toHaveBeenCalled();
  expect(codepipeline.getExecution.mock.calls.every(([, id]) => id === 'automatic')).toBe(true);
});

test('approval pause followed by success resumes the same intended revision without another execution', async () => {
  let approved = false;
  const codepipeline = { findExecution: vi.fn(async () => 'approved-run'), startExecution: vi.fn(async () => ({ executionId: 'redundant' })),
    async getExecution() { return { ...current, status: approved ? 'Succeeded' : 'InProgress', revisionId, approvalPending: !approved }; } };
  expect((await verifyPipelineHandoff({ codepipeline }, input)).status).toBe('awaiting-approval');
  approved = true;
  expect((await verifyPipelineHandoff({ codepipeline }, input)).status).toBe('control-plane-installed');
  expect(codepipeline.startExecution).not.toHaveBeenCalled();
});

test('waits for source-triggered visibility rather than starting work from an empty listing', async () => {
  const codepipeline = { findExecution: vi.fn().mockResolvedValueOnce(null).mockResolvedValue('event-run'),
    startExecution: vi.fn(async () => ({ executionId: 'duplicate' })), async getExecution() { return { ...current, status: 'Succeeded', revisionId }; } };
  await verifyPipelineHandoff({ codepipeline }, input);
  expect(codepipeline.findExecution).toHaveBeenCalledTimes(2);
  expect(codepipeline.startExecution).not.toHaveBeenCalled();
});

test('missing matching source execution times out without reporting success or starting another run', async () => {
  const codepipeline = { async findExecution() { return null; }, startExecution: vi.fn(async () => ({ executionId: 'wrong-run' })),
    async getExecution() { return { status: 'Succeeded', revisionId: 'b'.repeat(40) }; } };
  await expect(verifyPipelineHandoff({ codepipeline }, { ...input, timeoutMs: 1 })).rejects.toThrow(/revision|source|timed out/i);
  expect(codepipeline.startExecution).not.toHaveBeenCalled();
});

test('a successful execution with a different or missing artifact revision cannot prove installation', async () => {
  for (const actual of ['b'.repeat(40), undefined]) {
    const codepipeline = { async findExecution() { return 'wrong-source'; }, async startExecution() { return { executionId: 'wrong-source' }; },
      async getExecution() { return { ...current, status: 'Succeeded', revisionId: actual }; } };
    await expect(verifyPipelineHandoff({ codepipeline }, input)).rejects.toThrow(/revision|source/i);
  }
});

test('bootstrap follows a same-commit restart on the current pipeline version, not older history', async () => {
  const codepipeline = {
    findExecution: vi.fn(async (_name: string, _revision: string, exclude?: ReadonlySet<string>) =>
      ['cancelled', 'stale', 'replacement'].find((id) => !exclude?.has(id)) ?? null),
    getExecution: vi.fn(async (_name: string, id: string) => ({ revisionId, currentPipelineVersion: 5,
      pipelineVersion: id === 'replacement' ? 5 : id === 'stale' ? 4 : 3,
      status: id === 'replacement' ? 'InProgress' : id === 'stale' ? 'Succeeded' : 'Cancelled', approvalPending: id === 'replacement' })),
  };
  const result = await verifyPipelineHandoff({ codepipeline }, { ...input, timeoutMs: 1_000 });
  expect(result.status).toBe('awaiting-approval');
  expect(result.pending.join(' ')).toContain('execution replacement');
  expect(codepipeline.getExecution.mock.calls.map(([, id]) => id)).toEqual(['cancelled', 'stale', 'replacement']);
});

test.each(['Succeeded', 'InProgress'])('a rerun skips an older same-commit %s execution without first seeing cancellation', async (status) => {
  const codepipeline = {
    findExecution: vi.fn(async (_name: string, _revision: string, exclude?: ReadonlySet<string>) =>
      ['stale', 'replacement'].find((id) => !exclude?.has(id)) ?? null),
    getExecution: vi.fn(async (_name: string, id: string) => ({ revisionId, currentPipelineVersion: 5,
      pipelineVersion: id === 'replacement' ? 5 : 4, status: id === 'replacement' ? 'InProgress' : status, approvalPending: true })),
  };
  const result = await verifyPipelineHandoff({ codepipeline }, { ...input, timeoutMs: 1_000 });
  expect(result.status).toBe('awaiting-approval');
  expect(result.pending.join(' ')).toContain('execution replacement');
});

test.each([{}, { pipelineVersion: 5, currentPipelineVersion: 4 }])('unproven current version cannot prove installation (%o)', async (versions) => {
  const codepipeline = { async findExecution() { return 'unverified'; },
    async getExecution() { return { status: 'Succeeded', revisionId, ...versions }; } };
  await expect(verifyPipelineHandoff({ codepipeline }, input)).rejects.toThrow(/version/);
});

test.each(['Cancelled', 'Failed', 'Stopped'])('a %s execution without proof of a newer definition stays terminal', async (status) => {
  const codepipeline = { findExecution: vi.fn(async () => 'first'),
    async getExecution() { return { status, revisionId, pipelineVersion: 3, currentPipelineVersion: 3 }; } };
  await expect(verifyPipelineHandoff({ codepipeline }, input)).rejects.toThrow(new RegExp(`first.*${status}`));
  expect(codepipeline.findExecution).toHaveBeenCalledOnce();
});

test('a replacement with a different artifact revision cannot be approved or prove installation', async () => {
  const codepipeline = { findExecution: vi.fn().mockResolvedValueOnce('cancelled').mockResolvedValue('replacement'),
    getExecution: vi.fn().mockResolvedValueOnce({ status: 'Cancelled', revisionId, pipelineVersion: 3, currentPipelineVersion: 4 })
      .mockResolvedValue({ status: 'Succeeded', revisionId: 'b'.repeat(40), pipelineVersion: 4, currentPipelineVersion: 4 }) };
  await expect(verifyPipelineHandoff({ codepipeline }, input)).rejects.toThrow(/replacement.*source revision differs/);
});

function sdk(options: { revision?: string; repeatedToken?: boolean } = {}) {
  const reads: { name: string; input: any }[] = [];
  const client = { async send(command: any) {
    const name = command.constructor.name; reads.push({ name, input: command.input });
    if (name === 'GetPipelineCommand') return { pipeline: { name: 'OrgPipe', version: 4, stages: [
      { name: 'SourceStage', actions: [{ name: 'NativeSource', actionTypeId: { category: 'Source', provider: 'CodeCommit' },
        configuration: { RepositoryName: 'organization', BranchName: 'main' }, outputArtifacts: [{ name: 'OrganizationRevision' }] }] },
      { name: 'ReviewFoundation', actions: [{ name: 'Review', actionTypeId: { category: 'Approval' } }] },
    ] } };
    if (name === 'ListPipelineExecutionsCommand') return !command.input.nextToken || options.repeatedToken
      ? { pipelineExecutionSummaries: [{ pipelineExecutionId: 'other-revision', sourceRevisions: [{ actionName: 'NativeSource', revisionId: 'b'.repeat(40) }] }], nextToken: 'page2' }
      : { pipelineExecutionSummaries: [{ pipelineExecutionId: 'intended', sourceRevisions: [{ actionName: 'NativeSource', revisionId }] }] };
    if (name === 'GetPipelineExecutionCommand') return { pipelineExecution: { pipelineName: 'OrgPipe', pipelineExecutionId: command.input.pipelineExecutionId,
      status: 'InProgress', pipelineVersion: 4, artifactRevisions: [{ name: 'OrganizationRevision', revisionId: options.revision ?? revisionId }] } };
    if (name === 'GetPipelineStateCommand') return { pipelineName: 'OrgPipe', stageStates: [{ stageName: 'ReviewFoundation', latestExecution: { pipelineExecutionId: 'intended' },
      actionStates: [{ actionName: 'Review', latestExecution: { status: 'InProgress', token: 'token' } }] }] };
    throw new Error(`unexpected SDK operation: ${name}`);
  } } as unknown as CodePipelineClient;
  return { client, reads };
}

test('SDK execution selection paginates and binds the actual CodeCommit action revision, not merely a paused pipeline', async () => {
  const f = sdk(); const client = createHandoffClient(f.client);
  expect(await client.findExecution('OrgPipe', revisionId)).toBe('intended');
  expect(await client.getExecution('OrgPipe', 'intended')).toEqual({ status: 'InProgress', revisionId, approvalPending: true, pipelineVersion: 4, currentPipelineVersion: 4 });
  expect(f.reads.filter((r) => r.name === 'ListPipelineExecutionsCommand').map((r) => r.input.nextToken)).toEqual([undefined, 'page2']);
  expect(f.reads.some((r) => /Start|Put/.test(r.name))).toBe(false);
});

test('SDK execution listing rejects repeated pagination tokens instead of looping', async () => {
  const f = sdk({ repeatedToken: true });
  await expect(createHandoffClient(f.client).findExecution('OrgPipe', revisionId)).rejects.toThrow(/pagination|token/i);
});
