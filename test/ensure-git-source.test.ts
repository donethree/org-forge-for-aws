import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { commitGeneratedFile, ensureInitialGitRevision } from '../lib/bootstrap/ensure-git-source.js';
import { runCommand } from '../lib/bootstrap/run-command.js';

async function git(cwd: string, ...args: string[]) {
  return runCommand('git', args, {});
}

async function localRepoWithCommit(tag: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-local-'));
  const run = ( ...args: string[]) => runCommand('git', ['-C', dir, ...args], {});
  await run('init', '-b', 'main');
  await run('config', 'user.email', 'test@example.com');
  await run('config', 'user.name', 'test');
  await run('commit', '--allow-empty', '-m', `init ${tag}`);
  return dir;
}

async function bareRemote(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-remote-'));
  await runCommand('git', ['init', '--bare', '--initial-branch=main', dir], {});
  return dir;
}

test('pushes initial commit to empty remote', async () => {
  const workdir = await localRepoWithCommit('a');
  const remoteUrl = await bareRemote();
  const result = await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl });
  expect(result).toBe('pushed');
  const ls = await git(workdir, 'ls-remote', remoteUrl, 'main');
  expect(ls.stdout).toContain('refs/heads/main');
});

test('already-seeded when remote matches', async () => {
  const workdir = await localRepoWithCommit('b');
  const remoteUrl = await bareRemote();
  const input = { workdir, remoteUrl };
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toBe('pushed');
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toBe('already-seeded');
});

test('refuses foreign history', async () => {
  const workdir = await localRepoWithCommit('c');
  const foreign = await localRepoWithCommit('d');
  const remoteUrl = await bareRemote();
  await runCommand('git', ['-C', foreign, 'push', remoteUrl, 'main'], {});
  await expect(ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl })).rejects.toThrow(
    /refusing|unexpected history/i,
  );
  const ls = await git(workdir, 'ls-remote', remoteUrl, 'main');
  expect(ls.stdout).not.toContain(await git(workdir, 'rev-parse', 'HEAD').then((r) => r.stdout.trim()));
});

test('commitGeneratedFile stages and commits before seeding', async () => {
  const run = vi.fn().mockImplementation(async (_cmd: string, args: string[]) => ({
    stdout: args.includes('status') ? ' M config/organization.generated.ts' : '',
    exitCode: 0,
  }));
  await commitGeneratedFile({ run }, { workdir: '/repo' });
  expect(run.mock.calls).toEqual([
    ['git', ['-C', '/repo', 'add', 'config/organization.generated.ts'], {}],
    ['git', ['-C', '/repo', 'status', '--porcelain', '--', 'config/organization.generated.ts'], {}],
    ['git', ['-C', '/repo', 'commit', '-m', 'chore: refresh organization.generated.ts from AWS'], {}],
  ]);
});

test('commitGeneratedFile skips commit on clean tree', async () => {
  const workdir = await localRepoWithCommit('e');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(workdir, 'README.md'), 'hi\n');
  await runCommand('git', ['-C', workdir, 'add', '-A'], {});
  await runCommand('git', ['-C', workdir, 'commit', '-qm', 'seed'], {});
  const before = (await runCommand('git', ['-C', workdir, 'rev-parse', 'HEAD'], {})).stdout.trim();
  await expect(commitGeneratedFile({ run: runCommand }, { workdir, path: 'README.md' })).resolves.toBeUndefined();
  const after = (await runCommand('git', ['-C', workdir, 'rev-parse', 'HEAD'], {})).stdout.trim();
  expect(after).toBe(before);
});

test('commitGeneratedFile tolerates non-git directories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-nogit-'));
  await expect(commitGeneratedFile({ run: runCommand }, { workdir: dir })).resolves.toBeUndefined();
});
