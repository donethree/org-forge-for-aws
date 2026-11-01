import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';

function build(extra: Record<string, unknown> = {}, projectKey?: string) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false, ...(projectKey ? { projectKey } : {}) } });
  const stack = new MemberBaselineStack(app, 'B', { initializationMode: 'foundation', orgInfraAccountId: '222222222222',
    env: { account: '666666666666', region: 'us-west-2' }, ...extra } as never);
  return Template.fromStack(stack);
}

test('member platform trust admits only the exact organization build, with no project or image grants', () => {
  const resources = Object.values(build().toJSON().Resources) as any[];
  const role = resources.find((r) => r.Type === 'AWS::IAM::Role');
  expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{
    Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':iam::222222222222:root']] } },
    Condition: { StringEquals: { 'aws:PrincipalArn': ['arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole'] } },
  }]);
  const statements = resources.filter((r) => r.Type === 'AWS::IAM::Policy').flatMap((r) => r.Properties.PolicyDocument.Statement);
  expect(JSON.stringify(statements)).not.toMatch(/ecr:|ec2:|ProjectBuildRole/);
  expect(JSON.stringify(statements.find((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('sts:AssumeRole')).Resource)).toContain('cdk-hnb659fds-');
});

test.each([
  [{ initializationMode: undefined }, undefined],
  [{ initializationMode: 'project', buildRoleArnsByProject: { alpha: ['arn:aws:iam::222222222222:role/Build'] } }, 'alpha'],
  [{}, 'unknown'],
])('obsolete or implicit project initialization is not an account-wide trust fallback', (extra, key) => {
  expect(() => build(extra!, key)).toThrow(/mode|project|foundation/i);
});
