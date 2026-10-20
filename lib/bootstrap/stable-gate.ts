import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { runCommand } from './run-command.js';
import { assertStableKeys, toStableProjects, type OrganizationConfig } from '../config/schema.js';

/** Materialize `<revision>` worktree state via clone+checkout (text-only git ops). */
async function materializeRevision(
  run: typeof runCommand,
  workdir: string,
  revision: string,
): Promise<string | null> {
  try {
    await run('git', ['-C', workdir, 'cat-file', '-e', `${revision}:config/organization.config.ts`], { timeoutMs: 120_000 });
  } catch {
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-rev-'));
  await run('git', ['clone', '-q', '--no-checkout', workdir, dir], { timeoutMs: 120_000 });
  await run('git', ['-C', dir, 'checkout', '-q', revision], { timeoutMs: 120_000 });
  return dir;
}

/**
 * Fail bootstrap when project keys or account names changed since the
 * deployed revision. First run (no prior revision) skips.
 */
export async function checkStableAgainstRevision(
  deps: { run: typeof runCommand },
  input: { workdir: string; revision?: string; current: OrganizationConfig },
): Promise<void> {
  const revision = input.revision ?? 'HEAD';
  const dir = await materializeRevision(deps.run, input.workdir, revision);
  if (!dir) {
    console.warn('warning: rename gate skipped: source history unavailable; deployed-state identity checks are NOT enforced in CODE_ZIP builds');
    return;
  }
  const previous = (
    await import(pathToFileURL(join(dir, 'config', 'organization.config.ts')).href)
  ).default as OrganizationConfig;
  assertStableKeys(toStableProjects(previous), toStableProjects(input.current));
}
