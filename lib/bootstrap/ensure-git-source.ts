import { isAbsolute, normalize } from 'node:path';
import { devNull } from 'node:os';
import { CommandFailed, type runCommand } from './run-command.js';

export interface EnsureGitSourceInput {
  workdir: string;
  remoteName?: string;
  remoteUrl: string;
  trackingBranch?: string;
  sourceEnv: NodeJS.ProcessEnv;
}
type Runner = { run: typeof runCommand };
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

/** Run before management mutation, then recheck staging immediately before commit. */
export async function assertBootstrapGitPrerequisites(deps: Runner, input: { workdir: string }): Promise<void> {
  try {
    await deps.run('git', ['--version'], { timeoutMs: GIT_TIMEOUT });
    await deps.run('aws', ['--version'], { timeoutMs: GIT_TIMEOUT });
    await assertGeneratedFileStaging(deps, input);
    await deps.run('git', ['-C', input.workdir, 'var', 'GIT_AUTHOR_IDENT'], { timeoutMs: GIT_TIMEOUT });
    await deps.run('git', ['-C', input.workdir, 'var', 'GIT_COMMITTER_IDENT'], { timeoutMs: GIT_TIMEOUT });
  } catch (error) {
    throw new Error(`bootstrap Git/AWS CLI prerequisites failed before deployment: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

/** Bootstrap only: commit exactly the disposable generated file, never the caller's index. */
export async function commitGeneratedFile(deps: Runner, input: { workdir: string; path?: string }): Promise<void> {
  const file = generatedPath(input.path);
  const at = (args: string[]) => deps.run('git', ['-C', input.workdir, '--literal-pathspecs', ...args], { timeoutMs: GIT_TIMEOUT });
  await assertGeneratedFileStaging(deps, input);
  await at(['add', '--', file]);
  await assertGeneratedFileStaging(deps, input);
  const changed = await at(['diff', '--cached', '--name-only', '-z', '--', file]);
  if (!changed.stdout) return;
  await at(['commit', '--only', '-m', 'chore: refresh organization.generated.ts from AWS', '--', file]);
}

function sourceGitEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!input.AWS_ACCESS_KEY_ID || !input.AWS_SECRET_ACCESS_KEY || !input.AWS_SESSION_TOKEN) throw new Error('source-account static session credentials are required for Git seeding');
  const env = { ...process.env, ...input };
  for (const key of Object.keys(env)) {
    if (/^(AWS_(PROFILE|DEFAULT_PROFILE|ROLE_ARN|ROLE_SESSION_NAME|WEB_IDENTITY_TOKEN_FILE|CONTAINER_CREDENTIALS_.*)|GIT_CONFIG_(COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)|GIT_ASKPASS|SSH_ASKPASS)$/.test(key)) env[key] = undefined;
  }
  env.AWS_CONFIG_FILE = devNull;
  env.AWS_SHARED_CREDENTIALS_FILE = devNull;
  if (input.AWS_REGION) env.AWS_DEFAULT_REGION = input.AWS_REGION;
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/** Compare, fetch and push exactly HEAD to the same destination, never a local main. */
export async function ensureInitialGitRevision(deps: Runner, input: EnsureGitSourceInput): Promise<'pushed' | 'already-seeded'> {
  const env = sourceGitEnv(input.sourceEnv);
  if (!isAbsolute(input.remoteUrl)) {
    let remote: URL;
    try { remote = new URL(input.remoteUrl); } catch { throw new Error('Git remote must be a credential-free HTTPS URL'); }
    if (remote.protocol !== 'https:' || remote.username || remote.password || remote.search || remote.hash) throw new Error('Git remote URL must be HTTPS without credentials or tokens');
  }
  const remoteName = input.remoteName ?? 'codecommit';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(remoteName)) throw new Error('invalid Git remote name');
  const destination = `refs/heads/${input.trackingBranch ?? 'main'}`;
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
  if (remoteSha === head) return 'already-seeded';
  if (remoteSha) {
    await at(['fetch', '--no-tags', remoteName, destination]);
    if ((await at(['rev-parse', 'FETCH_HEAD'])).stdout.trim() !== remoteSha) throw new Error('remote revision changed during seeding: inspect and retry');
    try { await at(['merge-base', '--is-ancestor', remoteSha, head]); } catch (error) {
      if (!(error instanceof CommandFailed) || error.exitCode !== 1) throw error;
      throw new Error('refusing to seed: remote has unexpected history and is not an ancestor of local HEAD', { cause: error });
    }
  }
  // Recheck local HEAD too: do not compare one revision then push another.
  if ((await at(['rev-parse', '--verify', 'HEAD'])).stdout.trim() !== head) throw new Error('local HEAD changed during seeding: inspect and retry');
  await at(['push', remoteName, `HEAD:${destination}`]);
  return 'pushed';
}
