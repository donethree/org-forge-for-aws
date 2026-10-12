import { expect, test, vi } from 'vitest';
import { deployMemberStacks } from '../lib/pipeline/deploy-members.js';

function deps() {
  const sts = {
    assumeRole: vi.fn().mockResolvedValue({ AccessKeyId: 'M', SecretAccessKey: 'S', SessionToken: 'T' }),
  };
  const run = vi.fn().mockResolvedValue({ stdout: '', exitCode: 0 });
  return { sts, run };
}

const targets = [
  { name: 'dns', accountId: '444444444444', region: 'us-west-2', stackName: 'CentralDomainStack' },
  { name: 'images', accountId: '555555555555', region: 'us-west-2', stackName: 'ImagesStack' },
];

test('deploys stacks sequentially with member env', async () => {
  const d = deps();
  const result = await deployMemberStacks(d, { targets });
  expect(result).toEqual({ dns: 'deployed', images: 'deployed' });
  expect(d.run.mock.calls.map((c) => (c[1] as string[]).slice(2, 4))).toEqual([
    ['CentralDomainStack', '--require-approval'],
    ['ImagesStack', '--require-approval'],
  ]);
  for (const call of d.run.mock.calls) {
    const env = (call[2] as { env: NodeJS.ProcessEnv }).env;
    expect(env['AWS_ACCESS_KEY_ID']).toBe('M');
    expect(env['AWS_REGION']).toBe('us-west-2');
  }
  expect(process.env['AWS_ACCESS_KEY_ID']).not.toBe('M');
});

test('assumes access role per account', async () => {
  const d = deps();
  await deployMemberStacks(d, { targets });
  expect(d.sts.assumeRole).toHaveBeenCalledWith(
    expect.objectContaining({ RoleArn: 'arn:aws:iam::444444444444:role/OrganizationAccountAccessRole' }),
  );
  expect(d.sts.assumeRole).toHaveBeenCalledWith(
    expect.objectContaining({ RoleArn: 'arn:aws:iam::555555555555:role/OrganizationAccountAccessRole' }),
  );
});

test('aborts on first failure naming the target', async () => {
  const d = deps();
  d.run.mockResolvedValueOnce({ stdout: '', exitCode: 0 }).mockRejectedValueOnce(new Error('cdk blew up'));
  const three = [...targets, { name: 'source', accountId: '333333333333', region: 'us-west-2', stackName: 'AppReposStack' }];
  await expect(deployMemberStacks(d, { targets: three })).rejects.toThrow(/images/);
  expect(d.run).toHaveBeenCalledTimes(2);
});

test('passes context flags to cdk deploy', async () => {
  const d = deps();
  await deployMemberStacks(d, {
    targets: [{ name: 'beta', accountId: '666666666666', region: 'us-west-2', stackName: 'ChildZone', context: { parentZoneId: 'Z1', roleArn: 'arn:r' } }],
  });
  const argv = d.run.mock.calls[0][1] as string[];
  expect(argv).toContain('-c');
  expect(argv).toContain('parentZoneId=Z1');
  expect(argv).toContain('roleArn=arn:r');
});
