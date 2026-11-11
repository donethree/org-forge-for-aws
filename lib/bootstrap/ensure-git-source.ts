import { isAbsolute, normalize } from 'node:path';
import { createHash } from 'node:crypto';
import { CommandFailed, type runCommand } from './run-command.js';
import { withAwsCliSession } from './cli-session.js';
import type { CredentialChain } from './credentials.js';

export interface EnsureGitSourceInput {
  workdir: string;
  remoteName?: string;
  remoteUrl: string;
  trackingBranch?: string;
  sourceChain: CredentialChain;
  /** Committed source consumed before bootstrap; excludes its generated projection. */
  expectedSourceFingerprint?: string;
}
type Runner = { run: typeof runCommand };
export interface SeededGitRevision { status: 'pushed' | 'already-seeded'; revisionId: string }
const GIT_TIMEOUT = 120_000;

function generatedPath(path = 'config/organization.generated.ts') {
  if (isAbsolute(path) || normalize(path) !== path || path.startsWith('../') || !path || path.includes('\0')) throw new Error('generated path must be an exact relative file path');
  return path;
}

export async function assertGeneratedFileStaging(deps: Runner, input: { workdir: string; path?: string }): Promise<void> {
  const file = generatedPath(input.path);
  const staged = await deps.run('git', ['-C', input.workdir, '--literal-pathspecs', 'diff', '--cached', '--name-only', '--no-renames', '-z'], { timeoutMs: GIT_TIMEOUT });
  const other = staged.stdout.split('\0').filter((path) => path && path !== file);
  if (other.length) throw new Error(`unrelated staged paths would be included in bootstrap work: unstage them before proceeding (${other.join(', ')})`);
}

/** No checkout-only configuration may differ from the revision being seeded. */
export async function assertCommittedBootstrapSource(deps: Runner, input: {
  workdir: string; path?: string; expectedSourceFingerprint?: string;
}): Promise<string> {
  const file = generatedPath(input.path);
  await assertGeneratedFileStaging(deps, input);
  const at = (args: string[]) => deps.run('git', ['-C', input.workdir, '--literal-pathspecs', ...args], { timeoutMs: GIT_TIMEOUT });
  await at(['rev-parse', '--verify', 'HEAD']);
  const tracked = await at(['diff', 'HEAD', '--name-only', '--no-renames', '-z']);
  const untracked = await at(['ls-files', '--others', '--exclude-standard', '-z']);
  // Include ignored configuration imports too, without enumerating dependencies,
  // CDK output or task artifacts. Configuration may not import those disposable trees.
  const ignored = await deps.run('git', ['-C', input.workdir, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', '.',
    ':(exclude)node_modules', ':(exclude)**/node_modules', ':(exclude)cdk.out', ':(exclude)dist', ':(exclude).superpowers'], { timeoutMs: GIT_TIMEOUT });
  const ignoredSource = ignored.stdout.split('\0').filter((p) => /^(config|bin|lib|scripts)\//.test(p) || /\.(?:[cm]?[jt]sx?|json|ya?ml)$/.test(p));
  const dirty = [...tracked.stdout.split('\0'), ...untracked.stdout.split('\0'), ...ignoredSource].filter((p) => p && p !== file);
  if (dirty.length) throw new Error(`bootstrap deployment source must be committed before mutation or seeding; inspect and commit intended source, never secrets (${[...new Set(dirty)].join(', ')})`);
  const tree = await at(['ls-tree', '-r', '-z', 'HEAD']);
  const records = tree.stdout.split('\0').filter((entry) => entry && entry.slice(entry.indexOf('\t') + 1) !== file);
  if (records.some((entry) => entry.startsWith('120000 '))) throw new Error('bootstrap source must not contain symlinks to checkout-external configuration');
  const fingerprint = createHash('sha256').update(records.join('\0')).digest('hex');
  if (input.expectedSourceFingerprint && fingerprint !== input.expectedSourceFingerprint) throw new Error('committed bootstrap source changed after validation: inspect and restart bootstrap before seeding');
  return fingerprint;
}

/** Run before loading deployment config and before the first management mutation. */
export async function assertBootstrapGitPrerequisites(deps: Runner, input: { workdir: string }): Promise<string> {
  try {
    await deps.run('git', ['--version'], { timeoutMs: GIT_TIMEOUT });
    await deps.run('aws', ['--version'], { timeoutMs: GIT_TIMEOUT });
    const fingerprint = await assertCommittedBootstrapSource(deps, input);
    await deps.run('git', ['-C', input.workdir, 'var', 'GIT_AUTHOR_IDENT'], { timeoutMs: GIT_TIMEOUT });
    await deps.run('git', ['-C', input.workdir, 'var', 'GIT_COMMITTER_IDENT'], { timeoutMs: GIT_TIMEOUT });
    return fingerprint;
  } catch (error) {
    throw new Error(`bootstrap Git/AWS CLI prerequisites failed before deployment: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** Bootstrap only: commit exactly the disposable generated file, never the caller's index. */
export async function commitGeneratedFile(deps: Runner, input: { workdir: string; path?: string; expectedSourceFingerprint?: string }): Promise<void> {
  const file = generatedPath(input.path);
  const at = (args: string[]) => deps.run('git', ['-C', input.workdir, '--literal-pathspecs', ...args], { timeoutMs: GIT_TIMEOUT });
  await assertCommittedBootstrapSource(deps, input);
  await at(['add', '--', file]);
  await assertCommittedBootstrapSource(deps, input);
  const changed = await at(['diff', '--cached', '--name-only', '-z', '--', file]);
  if (!changed.stdout) return;
  await at(['commit', '--only', '-m', 'chore: refresh organization.generated.ts from AWS', '--', file]);
}

/** Sanitized Git child environment for repository seeding runs. */
export function sourceGitEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input };
  for (const key of Object.keys(env)) {
    if (/^(GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|GIT_ASKPASS|SSH_ASKPASS)$/.test(key)) env[key] = undefined;
  }
  if (input.AWS_REGION) env.AWS_DEFAULT_REGION = input.AWS_REGION;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/** Compare, fetch and push exactly HEAD to the same destination, never a local main. */
export async function ensureInitialGitRevision(deps: Runner, input: EnsureGitSourceInput): Promise<SeededGitRevision> {
  return withAwsCliSession(input.sourceChain, (env) => seedCommittedRevision(deps, input, sourceGitEnv(env)));
}

async function seedCommittedRevision(deps: Runner, input: EnsureGitSourceInput, env: NodeJS.ProcessEnv): Promise<SeededGitRevision> {
  if (!isAbsolute(input.remoteUrl)) {
    let remote: URL;
    try { remote = new URL(input.remoteUrl); } catch { throw new Error('Git remote must be a credential-free HTTPS URL'); }
    if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Git remote URL must be HTTPS without credentials or tokens');
  }
  const remoteName = input.remoteName ?? 'codecommit';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(remoteName)) throw new Error('invalid Git remote name');
  const destination = `refs/heads/${input.trackingBranch ?? 'main'}`;
  const sourceFingerprint = await assertCommittedBootstrapSource(deps, input);
  const at = (args: string[]) => deps.run('git', ['-C', input.workdir,
    '-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true', ...args],
  { env, timeoutMs: GIT_TIMEOUT });
  await at(['check-ref-format', destination]);
  const head = (await at(['rev-parse', '--verify', 'HEAD'])).stdout.trim();
  const remotes = (await at(['remote'])).stdout.trim().split(/\s+/);
  if (remotes.includes(remoteName)) {
    const existing = (await at(['remote', 'get-url', remoteName])).stdout.trim();
    if (existing !== input.remoteUrl) throw new Error(`remote '${remoteName}' points elsewhere (not overwriting): refusing to seed`);
  } else await at(['remote', 'add', remoteName, input.remoteUrl]);
  const lines = (await at(['ls-remote', '--heads', remoteName, destination])).stdout.trim().split('\n').filter(Boolean);
  if (lines.length > 1 || lines.some((line) => line.split(/\s+/)[1] !== destination)) throw new Error('Git remote returned unexpected destination refs');
  const remoteSha = lines[0]?.split(/\s+/)[0];
  if (remoteSha === head) return { status: 'already-seeded', revisionId: head };
  if (remoteSha) {
    await at(['fetch', '--no-tags', remoteName, destination]);
    if ((await at(['rev-parse', 'FETCH_HEAD'])).stdout.trim() !== remoteSha) throw new Error('remote revision changed during seeding: inspect and retry');
    try { await at(['merge-base', '--is-ancestor', remoteSha, head]); } catch (error) {
      if (!(error instanceof CommandFailed) || error.exitCode !== 1) throw error;
      throw new Error('refusing to seed: remote has unexpected history and is not an ancestor of local HEAD', { cause: error });
    }
  }
  // Recheck local HEAD too: do not compare one revision then push another.
  await assertCommittedBootstrapSource(deps, { ...input, expectedSourceFingerprint: sourceFingerprint });
  if ((await at(['rev-parse', '--verify', 'HEAD'])).stdout.trim() !== head) throw new Error('local HEAD changed during seeding: inspect and retry');
  await at(['push', remoteName, `HEAD:${destination}`]);
  return { status: 'pushed', revisionId: head };
}
