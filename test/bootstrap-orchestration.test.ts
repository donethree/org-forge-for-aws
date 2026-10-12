import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { checkStableAgainstRevision } from '../lib/bootstrap/stable-gate.js';
import { verifyPipelineHandoff } from '../lib/bootstrap/pipeline-handoff.js';
import type { OrganizationConfig } from '../lib/config/schema.js';
import { toStableProjects, validateOrganizationConfig } from '../lib/config/schema.js';
import example from '../config/organization.config.example.js';

const HERE = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

async function fixtureRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-gate-'));
  const git = (...args: string[]) => runCommand('git', ['-C', dir, ...args], {});
  await git('init', '-b', 'main');
  await git('config', 'user.email', 't@example.com');
  await git('config', 'user.name', 't');
  cpSync(join(HERE, 'lib'), join(dir, 'lib'), { recursive: true });
  cpSync(join(HERE, 'config', 'projects'), join(dir, 'config', 'projects'), { recursive: true });
  writeFileSync(join(dir, 'config', 'organization.config.ts'), "export { default } from './organization.config.example.js';\n");
  cpSync(join(HERE, 'config', 'organization.config.example.ts'), join(dir, 'config', 'organization.config.example.ts'));
  await git('add', '-A');
  await git('commit', '-qm', 'base');
  return dir;
}

test('stable gate passes on unchanged revision', async () => {
  const workdir = await fixtureRepo();
  const current = validateOrganizationConfig(example) as OrganizationConfig;
  await expect(checkStableAgainstRevision({ run: runCommand }, { workdir, current })).resolves.toBeUndefined();
});

test('stable gate fails on key rename', async () => {
  const workdir = await fixtureRepo();
  const current = JSON.parse(JSON.stringify(example)) as OrganizationConfig & { projects: { key: string }[] };
  current.projects[0].key = 'renamed';
  await expect(checkStableAgainstRevision({ run: runCommand }, { workdir, current })).rejects.toThrow(
    /migration|rename/i,
  );
});

test('stable gate skips with no prior revision', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-gate-empty-'));
  await runCommand('git', ['-C', dir, 'init', '-b', 'main'], {});
  const current = validateOrganizationConfig(example) as OrganizationConfig;
  await expect(
    checkStableAgainstRevision({ run: runCommand }, { workdir: dir, revision: 'HEAD', current }),
  ).resolves.toBeUndefined();
});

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
