import { afterEach, expect, test, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { ensureInitialGitRevision, assertBootstrapGitPrerequisites } from '../lib/bootstrap/ensure-git-source.js';
import type { RunCommandOpts } from '../lib/bootstrap/run-command.js';
import type { CredentialChain } from '../lib/bootstrap/credentials.js';
afterEach(() => vi.unstubAllEnvs());
const sourceChain: CredentialChain = { base: { kind: 'container' }, roles: [] };

test('every Git network request uses a refreshing source credential process and command-local AWS credential helper configuration', async () => {
  const calls: { args: string[]; opts: RunCommandOpts }[] = [];
  const inherited = { AWS_ACCESS_KEY_ID: 'SOURCE_ACCESS', AWS_SECRET_ACCESS_KEY: 'SOURCE_SECRET', AWS_SESSION_TOKEN: 'SOURCE_TOKEN',
    AWS_PROFILE: 'unrelated', AWS_ROLE_ARN: 'arn:wrong', AWS_WEB_IDENTITY_TOKEN_FILE: '/wrong', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://wrong',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!steal', GIT_ASKPASS: '/wrong' };
  for (const [key, value] of Object.entries(inherited)) vi.stubEnv(key, value);
  await ensureInitialGitRevision({ async run(_cmd, args, opts) {
    calls.push({ args, opts });
    if (args.includes('ls-remote')) expect(readFileSync(opts.env!.AWS_CONFIG_FILE!, 'utf8')).toContain('credential_process = ');
    const stdout = args.includes('ls-remote') ? `${'b'.repeat(40)}\trefs/heads/main\n`
      : args.includes('FETCH_HEAD') ? 'b'.repeat(40) : args.includes('rev-parse') ? 'a'.repeat(40) : '';
    return { stdout, exitCode: 0 };
  } }, { workdir: '/local', remoteUrl: 'https://git-codecommit.us-west-2.amazonaws.com/v1/repos/organization', sourceChain });
  const network = calls.filter((c) => c.args.some((a) => ['ls-remote', 'fetch', 'push'].includes(a)));
  expect(network.map((c) => c.args.find((arg) => ['ls-remote', 'fetch', 'push'].includes(arg)))).toEqual(['ls-remote', 'fetch', 'push']);
  for (const { args, opts } of network) {
    expect(opts.timeoutMs).toBe(120_000);
    expect(opts.env?.AWS_PROFILE).toBe('org-forge-session');
    for (const selector of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE',
      'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_ASKPASS']) expect(opts.env?.[selector], selector).toBeUndefined();
    expect(args).toEqual(expect.arrayContaining(['credential.helper=', 'credential.helper=!aws codecommit credential-helper $@', 'credential.UseHttpPath=true']));
    expect(args.join(' ')).not.toContain('SOURCE_SECRET');
    expect(existsSync(opts.env!.AWS_CONFIG_FILE!)).toBe(false);
  }
  const push = network.find((c) => c.args.includes('push'))!;
  expect(push.args.slice(-2)).toEqual(['codecommit', 'HEAD:refs/heads/main']);
  expect(push.args).not.toContain('--force');
});

test('credential-bearing remote URLs and a missing credential chain refuse before executing Git', async () => {
  const calls: string[] = [];
  const deps = { async run(cmd: string) { calls.push(cmd); return { stdout: '', exitCode: 0 }; } };
  await expect(ensureInitialGitRevision(deps, { workdir: '/local', remoteUrl: 'https://username:password@example.com/repo',
    sourceChain })).rejects.toThrow(/credential|URL/i);
  await expect(ensureInitialGitRevision(deps, { workdir: '/local', remoteUrl: 'https://example.com/repo', sourceChain: undefined as never })).rejects.toThrow(/credential|invalid|chain/i);
  expect(calls).toEqual([]);
});

test('bootstrap prerequisite failure is explicit and occurs before any mutation callback', async () => {
  const calls: string[] = [];
  await expect(assertBootstrapGitPrerequisites({ async run(cmd) {
    calls.push(cmd); if (cmd === 'aws') throw new Error('AWS CLI missing'); return { stdout: '', exitCode: 0 };
  } }, { workdir: '/local' })).rejects.toThrow(/AWS CLI|prerequisite/i);
  expect(calls).toEqual(['git', 'aws']);
});

test('missing Git commit identity fails prerequisites rather than failing after management creation', async () => {
  await expect(assertBootstrapGitPrerequisites({ async run(_cmd, args) {
    if (args.includes('var')) throw new Error('unable to auto-detect email address');
    return { stdout: '', exitCode: 0 };
  } }, { workdir: '/local' })).rejects.toThrow(/email|identity|prerequisite/i);
});
