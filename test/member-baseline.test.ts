import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new MemberBaselineStack(app, 'B', {
    orgInfraAccountId: '222222222222',
    env: { account: '666666666666', region: 'us-west-2' },
    ...props,
  } as never);
  return Template.fromStack(stack);
}

test('baseline trusts exact pipeline roles when given', () => {
  const t = synth({ trustedRoleArns: ['arn:aws:iam::222222222222:role/OrgForgePipelineRole'] });
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const deploy = roles.find((r) => r.Properties.RoleName === 'OrgForgeMemberDeployRole');
  expect(deploy).toBeTruthy();
  const trust = JSON.stringify(deploy.Properties.AssumeRolePolicyDocument);
  expect(trust).toContain('arn:aws:iam::222222222222:role/OrgForgePipelineRole');
  expect(trust).not.toContain('222222222222:root');
});

test('baseline keeps account trust without exact ARNs', () => {
  const t = synth({});
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const deploy = roles.find((r) => r.Properties.RoleName === 'OrgForgeMemberDeployRole');
  expect(JSON.stringify(deploy.Properties.AssumeRolePolicyDocument)).toContain('222222222222');
});
