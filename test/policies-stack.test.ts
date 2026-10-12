import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgePoliciesStack(app, 'P', { rootId: 'r-x', baselineStrategy: 'create', ...props } as never);
  return Template.fromStack(stack);
}

test('create mode attaches baseline to root only', () => {
  const t = synth({});
  const policies = Object.values(t.findResources('AWS::Organizations::Policy')) as any[];
  expect(policies).toHaveLength(1);
  const policy = policies[0].Properties;
  expect(policy.Type).toBe('SERVICE_CONTROL_POLICY');
  expect(policy.TargetIds).toEqual(['r-x']);
  expect(JSON.stringify(policy.Content)).toContain('DenyMemberLeaveOrSelfClose');
  const json = JSON.stringify(t.toJSON());
  expect(json).not.toContain('DetachPolicy');
  expect(json).not.toContain('FullAWSAccess');
});

test('adopt mode creates no policy', () => {
  const t = synth({ baselineStrategy: 'adopt', baselinePolicyId: 'p-adopted' });
  expect(Object.keys(t.findResources('AWS::Organizations::Policy'))).toHaveLength(0);
  t.hasOutput('AdoptedBaselinePolicyId', {});
  expect(JSON.stringify((t.toJSON() as any).Outputs)).toContain('p-adopted');
});

test('adopt without policy ID fails', () => {
  expect(() => synth({ baselineStrategy: 'adopt' })).toThrow(/baselinePolicyId/i);
});
