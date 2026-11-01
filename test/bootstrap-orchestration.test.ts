import { expect, test, vi } from 'vitest';
import { createHandoffClient, verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import type { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { toStableProjects, validateOrganizationConfig } from '../lib/config/schema.js';
import example from './fixtures/config.js';

test('handoff polls to success', async () => {
  const getExecution = vi
    .fn()
    .mockResolvedValueOnce({ status: 'InProgress' })
    .mockResolvedValueOnce({ status: 'InProgress' })
    .mockResolvedValueOnce({ status: 'Succeeded' });
  const codepipeline = { startExecution: vi.fn().mockResolvedValue({ executionId: 'exec-1' }), getExecution };
  expect(await verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe', timeoutMs: 5000, pollMs: 1 })).toEqual({ status: 'control-plane-installed', pending: [] });
  expect(getExecution).toHaveBeenCalledTimes(3);
});

test('handoff names pipeline on failure', async () => {
  const codepipeline = {
    startExecution: vi.fn().mockResolvedValue({ executionId: 'exec-9' }),
    getExecution: vi.fn().mockResolvedValue({ status: 'Failed' }),
  };
  await expect(verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe', pollMs: 1 })).rejects.toThrow(/OrgPipe.*exec-9|exec-9.*OrgPipe/i);
});

test('handoff times out bounded', async () => {
  const codepipeline = {
    startExecution: vi.fn().mockResolvedValue({ executionId: 'exec-2' }),
    getExecution: vi.fn().mockResolvedValue({ status: 'InProgress' }),
  };
  await expect(verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe', timeoutMs: 5, pollMs: 1 })).rejects.toThrow(/timed out/i);
});

test('current config maps to stable keys', () => {
  expect(toStableProjects(validateOrganizationConfig(example))[0].key).toBe('example');
});

test('a rerun reports an existing approval pause without queuing another execution behind it', async () => {
  const codepipeline = { async pendingApproval() { return 'exec-paused'; },
    async startExecution() { throw new Error('must not start a second execution'); }, async getExecution() { throw new Error('pause already verified'); } };
  const result = await verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe' });
  expect(result.status).toBe('awaiting-approval'); expect(result.pending.join(' ')).toContain('exec-paused');
});

test('a real pending human approval returns an incomplete bootstrap outcome instead of timing out or claiming success', async () => {
  const codepipeline = { async startExecution() { return { executionId: 'exec-approval' }; }, async getExecution() { return { status: 'InProgress', approvalPending: true }; } };
  const result = await verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe', timeoutMs: 10, pollMs: 1 });
  expect(result.status).toBe('awaiting-approval');
  expect(result.pending.join(' ')).toMatch(/OrgPipe.*exec-approval/);
  expect(result).not.toHaveProperty('ok', true);
});

test.each([true, false])('SDK approval detection binds the actual stage/action and execution, not a guessed approval-stage name (current=%s)', async (current) => {
  const requests: { name: string; input: any }[] = [];
  const client = { async send(command: any) {
    const name = command.constructor.name; requests.push({ name, input: command.input });
    if (name === 'GetPipelineExecutionCommand') return { pipelineExecution: { pipelineName: 'OrgPipe', pipelineExecutionId: command.input.pipelineExecutionId, status: 'InProgress' } };
    if (name === 'GetPipelineCommand') return { pipeline: { name: 'OrgPipe', stages: [{ name: 'ReviewFoundation', actions: [{ name: 'HumanReview', actionTypeId: { category: 'Approval' } }] }] } };
    if (name === 'GetPipelineStateCommand') return { pipelineName: 'OrgPipe', stageStates: [{ stageName: 'ReviewFoundation',
      latestExecution: { pipelineExecutionId: current ? 'exec-approval' : 'exec-older' }, actionStates: [{ actionName: 'HumanReview', latestExecution: { status: 'InProgress', token: 'approval-token' } }] }] };
    throw new Error(`unexpected read ${name}`);
  } } as unknown as CodePipelineClient;
  expect(await createHandoffClient(client).getExecution('OrgPipe', 'exec-approval')).toEqual({ status: 'InProgress', approvalPending: current });
  expect(requests).toEqual([{ name: 'GetPipelineExecutionCommand', input: { pipelineName: 'OrgPipe', pipelineExecutionId: 'exec-approval' } },
    { name: 'GetPipelineCommand', input: { name: 'OrgPipe' } }, { name: 'GetPipelineStateCommand', input: { name: 'OrgPipe' } }]);
  requests.length = 0;
  expect(await createHandoffClient(client).pendingApproval!('OrgPipe')).toBe(current ? 'exec-approval' : 'exec-older');
  expect(requests.map((r) => r.name)).toEqual(['GetPipelineCommand', 'GetPipelineStateCommand', 'GetPipelineExecutionCommand']);
  expect(requests[2].input).toEqual({ pipelineName: 'OrgPipe', pipelineExecutionId: current ? 'exec-approval' : 'exec-older' });
});
