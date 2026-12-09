import { App, CfnOutput } from 'aws-cdk-lib';
import { CfnPolicy } from 'aws-cdk-lib/aws-organizations';
import { expect, test } from 'vitest';
import { OrgForgePoliciesStack } from '../lib/management/org-forge-policies-stack.js';
import { resolveScpBaseline } from '../lib/policies/scp-baseline.js';
import { nativeContext } from './fixtures/native-context.js';

function build(props: Record<string, unknown> = {}) {
  const stack = new OrgForgePoliciesStack(new App({ autoSynth: false }), 'Policies', { rootId: 'r-x', baselineStrategy: 'create', ...props } as never);
  return { stack, policies: stack.node.findAll().filter((n): n is CfnPolicy => n instanceof CfnPolicy) };
}
test('generic policy synthesis owns only the unchanged baseline, even if passed old optional inputs', () => {
  const baseline = build({ scpGuardrails: false });
  expect(baseline.policies).toHaveLength(1); expect(baseline.policies[0].name).toBe('OrgForgeBaselineLeaveClose');
  expect(baseline.policies[0].targetIds).toEqual(['r-x']); expect(baseline.policies[0].type).toBe('SERVICE_CONTROL_POLICY');
  expect(JSON.stringify(baseline.policies[0].content)).toContain('DenyMemberLeaveOrSelfClose');
  expect(JSON.stringify(build().policies.map((p) => p.content))).not.toMatch(/DenyUnencryptedS3Uploads|ec2:RunInstances/);
  const gpu = build({ extraScps: ['deny-gpu-instances'] }).policies;
  expect(gpu.map((p) => p.name)).toEqual(['OrgForgeBaselineLeaveClose']);
});
test('external baseline mode requires an explicit ID and creates no replacement policy', () => {
  expect(() => build({ baselineStrategy: 'adopt' })).toThrow(/baselinePolicyId/i);
  const result = build({ baselineStrategy: 'adopt', baselinePolicyId: 'p-adopted' });
  expect(result.policies).toEqual([]);
  expect(result.stack.node.findAll().some((n) => n instanceof CfnOutput && n.value === 'p-adopted')).toBe(true);
});
test('a same-name baseline requires actual matching native physical ownership', () => {
  const { context } = nativeContext(); const policies = [{ Id: 'p-own', Name: 'OrgForgeBaselineLeaveClose' }, { Id: 'p-external', Name: 'ExternalBaseline' }];
  expect(() => resolveScpBaseline(policies, context.inventory)).toThrow(/ownership|ambiguous/i);
  context.inventory.stacks.OrgForgePoliciesStack = { ...structuredClone(context.inventory.stacks.OrgForgeBootstrapStack), stackName: 'OrgForgePoliciesStack', stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgePoliciesStack/native',
    template: { Resources: { BaselineLeaveClose: { Type: 'AWS::Organizations::Policy', Properties: { Name: 'OrgForgeBaselineLeaveClose' } } } }, physicalIds: { BaselineLeaveClose: 'p-other' } };
  context.inventory.manifest.stacks.OrgForgePoliciesStack = { state: 'owned', accountKeys: [] };
  expect(() => resolveScpBaseline(policies, context.inventory)).toThrow(/ownership|ambiguous/i);
  context.inventory.stacks.OrgForgePoliciesStack.physicalIds.BaselineLeaveClose = 'p-own';
  expect(resolveScpBaseline(policies, context.inventory)).toEqual({ strategy: 'create' });
  expect(() => resolveScpBaseline([policies[1]], context.inventory)).toThrow(/ownership|missing/i);
});
