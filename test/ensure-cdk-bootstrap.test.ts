import { expect, test, vi } from 'vitest';
import { ensureMemberCdkBootstrap } from '../lib/bootstrap/ensure-cdk-bootstrap.js';
function depsWithStacks(stacks: unknown[]) {
  const cfn = { describeStacks: vi.fn().mockResolvedValue({ Stacks: stacks }) };
  const run = vi.fn().mockResolvedValue({ stdout: '', exitCode: 0 });
  return { cfn, run };
}

const memberEnv = { AWS_ACCESS_KEY_ID: 'MEMBERKEY', AWS_SECRET_ACCESS_KEY: 'S', AWS_SESSION_TOKEN: 'T' };

test('missing CDKToolkit describes as absent and bootstraps', async () => {
  const missing = Object.assign(new Error('Stack with id CDKToolkit does not exist'), { name: 'ValidationError' });
  const cfn = { describeStacks: vi.fn().mockRejectedValue(missing) };
  const run = vi.fn().mockResolvedValue({ stdout: '', exitCode: 0 });
  const result = await ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'us-west-2', memberEnv });
  expect(result).toBe('created');
  expect(run).toHaveBeenCalledTimes(1);
});

test('skips when CDKToolkit exists', async () => {
  const { cfn, run } = depsWithStacks([{ StackName: 'CDKToolkit' }]);
  const result = await ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'us-west-2', memberEnv });
  expect(result).toBe('already-bootstrapped');
  expect(run).not.toHaveBeenCalled();
});

test('bootstraps with member env when absent', async () => {
  const { cfn, run } = depsWithStacks([]);
  const result = await ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'us-west-2', memberEnv });
  expect(result).toBe('created');
  expect(run).toHaveBeenCalledWith(
    'npx',
    ['cdk', 'bootstrap', 'aws://222222222222/us-west-2', '--qualifier', 'hnb659fds'],
    expect.objectContaining({ env: expect.objectContaining({ AWS_ACCESS_KEY_ID: 'MEMBERKEY' }), timeoutMs: 3_600_000 }),
  );
  expect(process.env['AWS_ACCESS_KEY_ID']).not.toBe('MEMBERKEY');
});

test('native bootstrap installs the toolkit with durable installation ownership tags', async () => {
  const { cfn, run } = depsWithStacks([]);
  await ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'eu-west-1', memberEnv, installationId: 'org-forge:111111111111:o-example' });
  expect(run).toHaveBeenCalledWith('npx', ['cdk', 'bootstrap', 'aws://222222222222/eu-west-1', '--qualifier', 'hnb659fds', '--tags', 'org-forge:installation=org-forge:111111111111:o-example'],
    expect.objectContaining({ env: memberEnv, timeoutMs: 3_600_000 }));
});

test('bootstrap failure surfaces redacted error', async () => {
  const { cfn, run } = depsWithStacks([]);
  run.mockRejectedValue(new Error('cdk exited with exit code 1\nAWS_SECRET_ACCESS_KEY=LEAKME'));
  await expect(
    ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'us-west-2', memberEnv }),
  ).rejects.toThrow(/222222222222/);
  try {
    await ensureMemberCdkBootstrap({ cfn, run }, { accountId: '222222222222', region: 'us-west-2', memberEnv });
    throw new Error('should have thrown');
  } catch (error) {
    expect(String(error)).toContain('222222222222');
    expect(String(error)).not.toContain('LEAKME');
    expect(String(error)).not.toContain('MEMBERKEY');
  }
});
