import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commitGeneratedFile, ensureInitialGitRevision } from '../lib/bootstrap/ensure-git-source.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
const sourceEnv = { ...process.env, AWS_ACCESS_KEY_ID: 'source-key', AWS_SECRET_ACCESS_KEY: 'source-secret', AWS_SESSION_TOKEN: 'source-token' };

async function git(cwd: string, ...args: string[]) {
  return runCommand('git', ['-C', cwd, ...args], {});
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
  const result = await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceEnv });
  expect(result).toBe('pushed');
  const ls = await git(workdir, 'ls-remote', remoteUrl, 'main');
  expect(ls.stdout).toContain('refs/heads/main');
});

test('already-seeded when remote matches', async () => {
  const workdir = await localRepoWithCommit('b');
  const remoteUrl = await bareRemote();
  const input = { workdir, remoteUrl, sourceEnv };
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toBe('pushed');
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toBe('already-seeded');
});

test('refuses foreign history', async () => {
  const workdir = await localRepoWithCommit('c');
  const foreign = await localRepoWithCommit('d');
  const remoteUrl = await bareRemote();
  await runCommand('git', ['-C', foreign, 'push', remoteUrl, 'main'], {});
  await expect(ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceEnv })).rejects.toThrow(
    /refusing|unexpected history/i,
  );
  const ls = await git(workdir, 'ls-remote', remoteUrl, 'main');
  expect(ls.stdout).not.toContain(await git(workdir, 'rev-parse', 'HEAD').then((r) => r.stdout.trim()));
});

test('commitGeneratedFile stages and commits before seeding', async () => {
  const workdir = await localRepoWithCommit('generated');
  mkdirSync(join(workdir, 'config'));
  writeFileSync(join(workdir, 'config/organization.generated.ts'), 'export default {};\n');
  await commitGeneratedFile({ run: runCommand }, { workdir });
  expect((await git(workdir, 'show', '--pretty=', '--name-only', 'HEAD')).stdout.trim()).toBe('config/organization.generated.ts');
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

test('bootstrap-only generated commits refuse non-git directories rather than hiding errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-nogit-'));
  await expect(commitGeneratedFile({ run: runCommand }, { workdir: dir })).rejects.toThrow();
});

test.each(['absent', 'stale'])('seeding always pushes feature HEAD when local main is %s', async (mainState) => {
  const workdir = await localRepoWithCommit(`feature-${mainState}`);
  const remoteUrl = await bareRemote();
  if (mainState === 'absent') await git(workdir, 'branch', '-m', 'feature');
  else {
    await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceEnv });
    await git(workdir, 'checkout', '-b', 'feature');
  }
  await git(workdir, 'commit', '--allow-empty', '-m', 'feature revision');
  const head = (await git(workdir, 'rev-parse', 'HEAD')).stdout.trim();
  await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceEnv });
  expect((await git(workdir, 'ls-remote', remoteUrl, 'refs/heads/main')).stdout.split(/\s/)[0]).toBe(head);
});

test('unrelated staged changes refuse before adding the generated file or committing anything', async () => {
  const workdir = await localRepoWithCommit('staged');
  mkdirSync(join(workdir, 'config'));
  writeFileSync(join(workdir, 'config/organization.generated.ts'), 'generated\n');
  writeFileSync(join(workdir, 'unrelated.txt'), 'operator work\n');
  await git(workdir, 'add', 'unrelated.txt');
  const head = (await git(workdir, 'rev-parse', 'HEAD')).stdout;
  await expect(commitGeneratedFile({ run: runCommand }, { workdir })).rejects.toThrow(/staged|unrelated/i);
  expect((await git(workdir, 'rev-parse', 'HEAD')).stdout).toBe(head);
  expect((await git(workdir, 'diff', '--cached', '--name-only')).stdout.trim()).toBe('unrelated.txt');
});
