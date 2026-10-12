import { expect, test, vi } from 'vitest';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { runCommand } from '../lib/bootstrap/run-command.js';
import { assumeMemberCredentials } from '../lib/bootstrap/member-account-credentials.js';

test('runCommand captures stdout and nonzero exit', async () => {
  await expect(runCommand('node', ['--version'], {})).resolves.toMatchObject({ exitCode: 0 });
  await expect(runCommand('node', ['-e', 'process.exit(3)'], {})).rejects.toThrow(/exit code 3/);
});

test('runCommand redacts secrets in errors', async () => {
  await expect(
    runCommand('node', ['-e', 'console.error("token=SECRET123");process.exit(1)'], { redact: [/SECRET123/g] }),
  ).rejects.toThrow(/token=\[redacted\]/);
});

test('assume retries unpropagated role, then succeeds', async () => {
  const assumeRole = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(new Error('not found'), { name: 'NoSuchEntityException' }))
    .mockResolvedValueOnce({ AccessKeyId: 'A', SecretAccessKey: 'S', SessionToken: 'T' });
  const env = await assumeMemberCredentials({ assumeRole } as never, 'arn:aws:iam::1:role/R', { delayMs: 1 });
  expect(env.AWS_ACCESS_KEY_ID).toBe('A');
  expect(assumeRole).toHaveBeenCalledTimes(2);
});

test('assume gives up after bounded retries', async () => {
  const assumeRole = vi.fn().mockRejectedValue(Object.assign(new Error('x'), { name: 'NoSuchEntityException' }));
  await expect(assumeMemberCredentials({ assumeRole } as never, 'r', { maxAttempts: 3, delayMs: 1 })).rejects.toThrow(
    /not yet propagated/i,
  );
  expect(assumeRole).toHaveBeenCalledTimes(3);
});

test('assume rethrows unexpected errors immediately', async () => {
  const assumeRole = vi.fn().mockRejectedValue(Object.assign(new Error('expired'), { name: 'ExpiredTokenException' }));
  await expect(assumeMemberCredentials({ assumeRole } as never, 'r', { delayMs: 1 })).rejects.toThrow(/expired/);
  expect(assumeRole).toHaveBeenCalledTimes(1);
});

test('credential mapper names the profile on expired tokens', () => {
  for (const name of ['ExpiredTokenException', 'UnrecognizedClientException', 'InvalidClientTokenId']) {
    const mapped = toCredentialError(Object.assign(new Error('bad'), { name }), 'management', 'preflight');
    expect(mapped.message).toContain('--profile management');
    expect(mapped.message).toContain('preflight');
  }
});

test('credential mapper matches expired text in child errors', () => {
  const mapped = toCredentialError(new Error('cdk deploy failed: ExpiredToken: token expired'), 'management', 'deploy');
  expect(mapped.message).toContain('--profile management');
});

test('credential mapper passes other errors through', () => {
  const original = Object.assign(new Error('nope'), { name: 'RoleNotPropagated' });
  expect(toCredentialError(original, 'management', 'x')).toBe(original);
});
