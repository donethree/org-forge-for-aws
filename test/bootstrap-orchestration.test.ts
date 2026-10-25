import { expect, test, vi } from 'vitest';
import { verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import { toStableProjects, validateOrganizationConfig } from '../lib/config/schema.js';
import example from '../config/organization.config.example.js';

test('handoff polls to success', async () => {
  const getExecution = vi
    .fn()
    .mockResolvedValueOnce({ status: 'InProgress' })
    .mockResolvedValueOnce({ status: 'InProgress' })
    .mockResolvedValueOnce({ status: 'Succeeded' });
  const codepipeline = { startExecution: vi.fn().mockResolvedValue({ executionId: 'exec-1' }), getExecution };
  await verifyPipelineHandoff({ codepipeline }, { pipelineName: 'OrgPipe', timeoutMs: 5000, pollMs: 1 });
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
