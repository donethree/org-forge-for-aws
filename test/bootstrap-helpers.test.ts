import { expect, test } from 'vitest';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { runCommand } from '../lib/bootstrap/run-command.js';

test('runCommand captures stdout and nonzero exit', async () => {
  await expect(runCommand('node', ['--version'], {})).resolves.toMatchObject({ exitCode: 0 });
  await expect(runCommand('node', ['-e', 'process.exit(3)'], {})).rejects.toThrow(/exit code 3/);
});

test('runCommand redacts secrets in errors', async () => {
  await expect(
    runCommand('node', ['-e', 'console.error("token=SECRET123");process.exit(1)'], { redact: [/SECRET123/g] }),
  ).rejects.toThrow(/token=\[redacted\]/);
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
