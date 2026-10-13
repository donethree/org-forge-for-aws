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

test('baseline grants scoped ECR + describe with project context', () => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  app.node.setContext('projectKey', 'payments');
  const stack = new MemberBaselineStack(app, 'B', { orgInfraAccountId: '222222222222', imagesAccountId: '555555555555', imagesRegion: 'us-west-2', env: { account: '666666666666', region: 'us-west-2' } });
  const text = JSON.stringify(Template.fromStack(stack).toJSON());
  expect(text).toContain('arn:aws:ecr:us-west-2:555555555555:repository/org-forge/payments');
  expect(text).toContain('ecr:BatchGetImage');
  expect(text).toContain('ecr:PutImage');
  expect(text).toContain('ec2:DescribeImages');
  expect(text).toContain('ec2:DescribeSnapshots');
  expect(text).not.toContain('org-forge/analytics');
});

test('baseline grants absent without context or props', () => {
  const plain = Template.fromStack(new MemberBaselineStack(new App({ context: { '@aws-cdk/core:versionReporting': false } }), 'B', { orgInfraAccountId: '222222222222', env: { account: '666666666666', region: 'us-west-2' } }));
  expect(JSON.stringify(plain.toJSON())).not.toContain('ecr:');
});
