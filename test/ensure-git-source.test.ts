import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { assertBootstrapGitPrerequisites, commitGeneratedFile, ensureInitialGitRevision } from '../lib/bootstrap/ensure-git-source.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
const sourceChain = { base: { kind: 'container' as const }, roles: [] };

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
  const result = await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain });
  expect(result).toEqual({ status: 'pushed', revisionId: (await git(workdir, 'rev-parse', 'HEAD')).stdout.trim() });
  const ls = await git(workdir, 'ls-remote', remoteUrl, 'main');
  expect(ls.stdout).toContain('refs/heads/main');
});

test('already-seeded when remote matches', async () => {
  const workdir = await localRepoWithCommit('b');
  const remoteUrl = await bareRemote();
  const input = { workdir, remoteUrl, sourceChain };
  const revisionId = (await git(workdir, 'rev-parse', 'HEAD')).stdout.trim();
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toEqual({ status: 'pushed', revisionId });
  expect(await ensureInitialGitRevision({ run: runCommand }, input)).toEqual({ status: 'already-seeded', revisionId });
});

test('refuses foreign history', async () => {
  const workdir = await localRepoWithCommit('c');
  const foreign = await localRepoWithCommit('d');
  const remoteUrl = await bareRemote();
  await runCommand('git', ['-C', foreign, 'push', remoteUrl, 'main'], {});
  await expect(ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain })).rejects.toThrow(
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
    await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain });
    await git(workdir, 'checkout', '-b', 'feature');
  }
  await git(workdir, 'commit', '--allow-empty', '-m', 'feature revision');
  const head = (await git(workdir, 'rev-parse', 'HEAD')).stdout.trim();
  await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain });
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

const prerequisites = { run: (cmd: string, args: string[], opts: Parameters<typeof runCommand>[2]) => cmd === 'aws'
  ? Promise.resolve({ stdout: 'aws-cli/fixture', exitCode: 0 }) : runCommand(cmd, args, opts) };

test('committed config symlink cannot smuggle mutable checkout-external source into bootstrap', async () => {
  const workdir = await localRepoWithCommit('symlink');
  const outside = mkdtempSync(join(tmpdir(), 'org-forge-external-source-'));
  try {
    mkdirSync(join(workdir, 'config'));
    writeFileSync(join(outside, 'source.ts'), 'export default { organizationName: "external" };\n');
    symlinkSync(join(outside, 'source.ts'), join(workdir, 'config/organization.config.ts'));
    await git(workdir, 'add', '.'); await git(workdir, 'commit', '-m', 'symlink configuration');
    await expect(assertBootstrapGitPrerequisites(prerequisites, { workdir })).rejects.toThrow(/symlink|external/i);
  } finally { rmSync(workdir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test.each(['unstaged', 'untracked-import', 'ignored-import'])('bootstrap refuses %s source before its first mutation', async (kind) => {
  const workdir = await localRepoWithCommit(kind);
  try {
    mkdirSync(join(workdir, 'config/projects'), { recursive: true });
    writeFileSync(join(workdir, 'config/organization.config.ts'), kind === 'unstaged' ? 'export default { organizationName: "old-org" };\n' : 'import project from "./projects/private.project.js"; export default { project };\n');
    if (kind === 'ignored-import') writeFileSync(join(workdir, '.gitignore'), 'config/projects/private.project.ts\n');
    await git(workdir, 'add', '.'); await git(workdir, 'commit', '-m', 'configuration');
    if (kind === 'unstaged') writeFileSync(join(workdir, 'config/organization.config.ts'), 'export default { organizationName: "new-org" };\n');
    else writeFileSync(join(workdir, 'config/projects/private.project.ts'), 'export default { key: "private" };\n');
    let mutated = false;
    const bootstrap = async () => { await assertBootstrapGitPrerequisites(prerequisites, { workdir }); mutated = true; };
    await expect(bootstrap()).rejects.toThrow(/commit|source/i);
    expect(mutated).toBe(false);
    expect((await git(workdir, 'show', 'HEAD:config/organization.config.ts')).stdout).not.toContain('new-org');
  } finally { rmSync(workdir, { recursive: true, force: true }); }
});

test.each(['dirty', 'new-commit'])('seeding refuses %s deployment source changed after bootstrap validation', async (kind) => {
  const workdir = await localRepoWithCommit(`changed-${kind}`); const remoteUrl = await bareRemote();
  try {
    mkdirSync(join(workdir, 'config'));
    writeFileSync(join(workdir, 'config/organization.config.ts'), 'export default { organizationName: "old-org" };\n');
    await git(workdir, 'add', '.'); await git(workdir, 'commit', '-m', 'configuration');
    const expectedSourceFingerprint = await assertBootstrapGitPrerequisites(prerequisites, { workdir });
    writeFileSync(join(workdir, 'config/organization.config.ts'), 'export default { organizationName: "new-org" };\n');
    if (kind === 'new-commit') { await git(workdir, 'add', '.'); await git(workdir, 'commit', '-m', 'unexpected new configuration'); }
    await expect(ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain, expectedSourceFingerprint })).rejects.toThrow(/commit|source/i);
    expect((await git(workdir, 'ls-remote', remoteUrl, 'refs/heads/main')).stdout).toBe('');
  } finally { rmSync(workdir, { recursive: true, force: true }); rmSync(remoteUrl, { recursive: true, force: true }); }
});

test('generated-only refresh preserves the validated source fingerprint and can be seeded', async () => {
  const workdir = await localRepoWithCommit('generated-consistency'); const remoteUrl = await bareRemote();
  try {
    const expectedSourceFingerprint = await assertBootstrapGitPrerequisites(prerequisites, { workdir });
    mkdirSync(join(workdir, 'config'));
    writeFileSync(join(workdir, 'config/organization.generated.ts'), 'export default {};\n');
    await commitGeneratedFile({ run: runCommand }, { workdir });
    expect(await assertBootstrapGitPrerequisites(prerequisites, { workdir })).toBe(expectedSourceFingerprint);
    expect(await ensureInitialGitRevision({ run: runCommand }, { workdir, remoteUrl, sourceChain, expectedSourceFingerprint })).toEqual({ status: 'pushed', revisionId: (await git(workdir, 'rev-parse', 'HEAD')).stdout.trim() });
  } finally { rmSync(workdir, { recursive: true, force: true }); rmSync(remoteUrl, { recursive: true, force: true }); }
});
