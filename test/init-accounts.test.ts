import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test, vi } from 'vitest';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { initAccounts } from '../lib/pipeline/init-accounts.js';

const memberEnv = { AWS_ACCESS_KEY_ID: 'M', AWS_SECRET_ACCESS_KEY: 'S', AWS_SESSION_TOKEN: 'T' };

function deps(scenarios: { toolkit?: boolean; baseline?: boolean }) {
  const sts = { assumeRole: vi.fn().mockResolvedValue({ AccessKeyId: 'M', SecretAccessKey: 'S', SessionToken: 'T' }) };
  const cfnFor = vi.fn().mockReturnValue({
    describeStacks: vi.fn().mockResolvedValue({ Stacks: scenarios.toolkit ? [{ StackName: 'CDKToolkit' }] : [] }),
  });
  const run = vi.fn().mockResolvedValue({ stdout: '', exitCode: 0 });
  const deployBaseline = vi.fn().mockResolvedValue(undefined);
  const baselinePresent = vi.fn().mockResolvedValue(scenarios.baseline ?? false);
  return { sts, cfnFor, run, deployBaseline, baselinePresent };
}

const input = { accounts: [{ name: 'beta', accountId: '666666666666' }], region: 'us-west-2' };

test('baseline role trusts org-infra only', () => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new MemberBaselineStack(app, 'B', { orgInfraAccountId: '222222222222', env: { account: '666666666666', region: 'us-west-2' } });
  const t = Template.fromStack(stack);
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const deploy = roles.find((r) => r.Properties.RoleName === 'OrgForgeMemberDeployRole');
  expect(deploy).toBeTruthy();
  const trust = JSON.stringify(deploy.Properties.AssumeRolePolicyDocument);
  expect(trust).toContain('222222222222');
  expect(trust).not.toContain('666666666666');
  t.hasOutput('OrgForgeMemberDeployRoleArn', {});
});

test('initializes fresh account end to end', async () => {
  const d = deps({});
  const result = await initAccounts(d, input);
  expect(result).toEqual({ beta: 'initialized' });
  expect(d.sts.assumeRole).toHaveBeenCalledWith(
    expect.objectContaining({ RoleArn: 'arn:aws:iam::666666666666:role/OrganizationAccountAccessRole' }),
  );
  expect(d.deployBaseline).toHaveBeenCalledTimes(1);
  expect(d.deployBaseline).toHaveBeenCalledWith('666666666666', expect.objectContaining({ AWS_ACCESS_KEY_ID: 'M' }), {});
});

test('project accounts deploy baseline with projectKey context', async () => {
  const d = deps({});
  await initAccounts(d, { accounts: [{ name: 'payments/beta', accountId: '666666666666', projectKey: 'payments' }], region: 'us-west-2' });
  expect(d.deployBaseline).toHaveBeenCalledWith('666666666666', expect.objectContaining({ AWS_ACCESS_KEY_ID: 'M' }), { projectKey: 'payments' });
});

test('skips fully-initialized account', async () => {
  const d = deps({ toolkit: true, baseline: true });
  const result = await initAccounts(d, input);
  expect(result).toEqual({ beta: 'already-initialized' });
  expect(d.deployBaseline).not.toHaveBeenCalled();
});

test('bootstraps but redeploys missing baseline', async () => {
  const d = deps({ toolkit: true, baseline: false });
  const result = await initAccounts(d, input);
  expect(result).toEqual({ beta: 'initialized' });
  expect(d.deployBaseline).toHaveBeenCalledTimes(1);
});
