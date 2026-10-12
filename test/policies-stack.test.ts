import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { tieredScpWarning } from '../lib/policies/scp-content.js';

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgePoliciesStack(app, 'P', { rootId: 'r-x', baselineStrategy: 'create', ...props } as never);
  return Template.fromStack(stack);
}

test('create mode attaches baseline to root only', () => {
  const t = synth({ scpGuardrails: false });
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

test('s3 deny present by default, gpu absent', () => {
  const t = synth({});
  const policies = Object.values(t.findResources('AWS::Organizations::Policy')) as any[];
  expect(policies).toHaveLength(2);
  const contents = policies.map((p) => JSON.stringify(p.Properties.Content)).join('\n');
  expect(contents).toContain('DenyUnencryptedS3Uploads');
  expect(contents).toContain('s3:PutObject');
  expect(contents).not.toContain('ec2:RunInstances');
});

test('gpu line enables gpu policy', () => {
  const t = synth({ extraScps: ['deny-gpu-instances'] });
  const policies = Object.values(t.findResources('AWS::Organizations::Policy')) as any[];
  expect(policies).toHaveLength(3);
  const contents = policies.map((p) => JSON.stringify(p.Properties.Content)).join('\n');
  expect(contents).toContain('ec2:RunInstances');
  expect(contents).toContain('g*');
  for (const p of policies) {
    expect(p.Properties.TargetIds).toEqual(['r-x']);
  }
});

test('master switch off removes s3 deny', () => {
  const t = synth({ scpGuardrails: false });
  expect(JSON.stringify(t.toJSON())).not.toContain('DenyUnencryptedS3Uploads');
});

test('adopt mode warns that tiered SCPs are skipped', () => {
  expect(tieredScpWarning('adopt', true)).toMatch(/tiered|skipped|adopt/i);
  expect(tieredScpWarning('create', true)).toBeNull();
  expect(tieredScpWarning('adopt', false)).toBeNull();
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
