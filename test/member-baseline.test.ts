import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';

function build(extra: Record<string, unknown>, projectKey?: string) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  if (projectKey) app.node.setContext('projectKey', projectKey);
  const stack = new MemberBaselineStack(app, 'B', {
    orgInfraAccountId: '222222222222',
    env: { account: '666666666666', region: 'us-west-2' },
    ...extra,
  } as never);
  return { app, template: JSON.stringify(Template.fromStack(stack).toJSON()) };
}

function trustFor(template: string): string {
  const parsed = JSON.parse(template) as any;
  const deploy = Object.values(parsed.Resources).find(
    (r: any) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeMemberDeployRole',
  ) as any;
  expect(deploy).toBeTruthy();
  return JSON.stringify(deploy.Properties.AssumeRolePolicyDocument);
}

const ALPHA = 'arn:aws:iam::222222222222:role/OrgForgeProjectBuildRoleAlphaBetaUsWest2';

test('an account-only project with no build principals never falls back to account-wide deployment trust', () => {
  const { template } = build({ buildRoleArnsByProject: { alpha: [] } }, 'alpha');
  const trust = trustFor(template);
  expect(trust).toContain('Deny');
  expect(trust).not.toContain('222222222222:root');
});
const BETA = 'arn:aws:iam::222222222222:role/OrgForgeProjectBuildRoleBetaBetaUsWest2';

test('contextual project trusts only its own build roles, via account principal', () => {
  const { template } = build(
    { buildRoleArnsByProject: { alpha: [ALPHA], beta: [BETA] } },
    'alpha',
  );
  const trust = trustFor(template);
  expect(trust).toContain('222222222222:root');
  expect(trust).toContain('aws:PrincipalArn');
  expect(trust).toContain('OrgForgeProjectBuildRoleAlphaBetaUsWest2');
  expect(trust).not.toContain('OrgForgeProjectBuildRoleBetaBetaUsWest2');
});

test('without project context the baseline falls back to account trust only', () => {
  const { template } = build({ buildRoleArnsByProject: { alpha: [ALPHA] } });
  const trust = trustFor(template);
  expect(trust).toContain('222222222222:root');
  expect(trust).not.toContain('OrgForgeProjectBuildRole');
});

test('unknown project context refuses synthesis rather than widening to account trust', () => {
  expect(() => build({ buildRoleArnsByProject: { alpha: [ALPHA] } }, 'unknown')).toThrow(/unknown project/i);
});

test('baseline grants scoped ECR + describe with project context', () => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  app.node.setContext('projectKey', 'payments');
  const stack = new MemberBaselineStack(app, 'B', { orgInfraAccountId: '222222222222', imagesAccountId: '555555555555', imagesRegion: 'us-west-2',
    buildRoleArnsByProject: { payments: ['arn:aws:iam::222222222222:role/OrgForgeProjectBuildRolePaymentsBetaUsWest2'] },
    env: { account: '666666666666', region: 'us-west-2' } });
  const text = JSON.stringify(Template.fromStack(stack).toJSON());
  expect(text).toContain('arn:aws:ecr:us-west-2:555555555555:repository/org-forge/payments');
  expect(text).toContain('ecr:BatchGetImage');
  expect(text).toContain('ecr:PutImage');
  expect(text).toContain('ec2:DescribeImages');
  expect(text).toContain('ec2:DescribeSnapshots');
  expect(text).toContain('sts:AssumeRole');
  expect(text).toContain('cdk-hnb659fds-');
  expect(text).not.toContain('org-forge/analytics');
});

test('baseline grants absent without context or props', () => {
  const plain = Template.fromStack(new MemberBaselineStack(new App({ context: { '@aws-cdk/core:versionReporting': false } }), 'B', { orgInfraAccountId: '222222222222', env: { account: '666666666666', region: 'us-west-2' } }));
  expect(JSON.stringify(plain.toJSON())).not.toContain('ecr:');
});
