import { expect, test } from 'vitest';
import { ensureInitialGitRevision, assertBootstrapGitPrerequisites } from '../lib/bootstrap/ensure-git-source.js';
import type { RunCommandOpts } from '../lib/bootstrap/run-command.js';

test('every Git network request uses ephemeral source credentials and command-local AWS credential helper configuration', async () => {
  const calls: { args: string[]; opts: RunCommandOpts }[] = [];
  const sourceEnv = { ...process.env, AWS_ACCESS_KEY_ID: 'SOURCE_ACCESS', AWS_SECRET_ACCESS_KEY: 'SOURCE_SECRET', AWS_SESSION_TOKEN: 'SOURCE_TOKEN',
    AWS_PROFILE: 'unrelated', AWS_ROLE_ARN: 'arn:wrong', AWS_WEB_IDENTITY_TOKEN_FILE: '/wrong', AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://wrong',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '!steal', GIT_ASKPASS: '/wrong' };
  await ensureInitialGitRevision({ async run(_cmd, args, opts) {
    calls.push({ args, opts });
    const stdout = args.includes('ls-remote') ? `${'b'.repeat(40)}\trefs/heads/main\n`
      : args.includes('FETCH_HEAD') ? 'b'.repeat(40) : args.includes('rev-parse') ? 'a'.repeat(40) : '';
    return { stdout, exitCode: 0 };
  } }, { workdir: '/local', remoteUrl: 'https://git-codecommit.us-west-2.amazonaws.com/v1/repos/organization', sourceEnv });
  const network = calls.filter((c) => c.args.some((a) => ['ls-remote', 'fetch', 'push'].includes(a)));
  expect(network.map((c) => c.args.find((arg) => ['ls-remote', 'fetch', 'push'].includes(arg)))).toEqual(['ls-remote', 'fetch', 'push']);
  for (const { args, opts } of network) {
    expect(opts.timeoutMs).toBe(120_000);
    expect(opts.env?.AWS_ACCESS_KEY_ID).toBe('SOURCE_ACCESS');
    expect(opts.env?.AWS_SECRET_ACCESS_KEY).toBe('SOURCE_SECRET');
    for (const selector of ['AWS_PROFILE', 'AWS_ROLE_ARN', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_ASKPASS']) expect(opts.env?.[selector], selector).toBeUndefined();
    expect(args).toEqual(expect.arrayContaining(['credential.helper=', 'credential.helper=!aws codecommit credential-helper $@', 'credential.UseHttpPath=true']));
    expect(args.join(' ')).not.toContain('SOURCE_SECRET');
  }
  const push = network.find((c) => c.args.includes('push'))!;
  expect(push.args.slice(-2)).toEqual(['codecommit', 'HEAD:refs/heads/main']);
  expect(push.args).not.toContain('--force');
});

test('credential-bearing remote URLs and missing source credentials refuse before executing Git', async () => {
  const calls: string[] = [];
  const deps = { async run(cmd: string) { calls.push(cmd); return { stdout: '', exitCode: 0 }; } };
  await expect(ensureInitialGitRevision(deps, { workdir: '/local', remoteUrl: 'https://username:password@example.com/repo',
    sourceEnv: { AWS_ACCESS_KEY_ID: 'A', AWS_SECRET_ACCESS_KEY: 'S', AWS_SESSION_TOKEN: 'T' } })).rejects.toThrow(/credential|URL/i);
  await expect(ensureInitialGitRevision(deps, { workdir: '/local', remoteUrl: 'https://example.com/repo', sourceEnv: {} })).rejects.toThrow(/credential/i);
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
