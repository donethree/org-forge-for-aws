import type { runCommand } from './run-command.js';

export interface EnsureGitSourceInput {
  workdir: string;
  remoteName?: string;
  remoteUrl: string;
  trackingBranch?: string;
}

/** Stage + commit the regenerated file so the seed push carries fresh IDs. */
export async function commitGeneratedFile(
  deps: { run: typeof runCommand },
  input: { workdir: string; path?: string },
): Promise<void> {
  const file = input.path ?? 'config/organization.generated.ts';
  await deps.run('git', ['-C', input.workdir, 'add', file], {});
  await deps.run('git', ['-C', input.workdir, 'commit', '-m', 'chore: refresh organization.generated.ts from AWS'], {});
}
/** Seed the organization repo. Refuses foreign history; never force-pushes. */
export async function ensureInitialGitRevision(
  deps: { run: typeof runCommand },
  input: EnsureGitSourceInput,
): Promise<'pushed' | 'already-seeded'> {
  const { run } = deps;
  const remoteName = input.remoteName ?? 'codecommit';
  const branch = input.trackingBranch ?? 'main';
  const at = (args: string[]) => run('git', ['-C', input.workdir, ...args], {});

  try {
    const existing = await at(['remote', 'get-url', remoteName]);
    if (existing.stdout.trim() !== input.remoteUrl) {
      throw new Error(`remote '${remoteName}' points elsewhere (not overwriting): refusing to seed`);
    }
  } catch (error) {
    if (/points elsewhere|refusing/.test((error as Error)?.message ?? '')) throw error;
    await at(['remote', 'add', remoteName, input.remoteUrl]);
  }

  const ls = await at(['ls-remote', remoteName, branch]);
  const remoteSha = ls.stdout.trim().split(/\s+/)[0] ?? '';
  if (remoteSha === '') {
    await at(['push', '-u', remoteName, branch]);
    return 'pushed';
  }
  const head = (await at(['rev-parse', 'HEAD'])).stdout.trim();
  if (remoteSha === head) return 'already-seeded';
  try {
    await at(['merge-base', '--is-ancestor', remoteSha, 'HEAD']);
  } catch {
    throw new Error(`refusing to seed: remote has unexpected history (${remoteSha.slice(0, 8)} is not an ancestor of local HEAD)`);
  }
  await at(['push', remoteName, branch]);
  return 'pushed';
}
