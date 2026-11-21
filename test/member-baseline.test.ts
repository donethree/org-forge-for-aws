import { App } from 'aws-cdk-lib';
import { CfnRole, CfnPolicy } from 'aws-cdk-lib/aws-iam';
import { expect, test } from 'vitest';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';

function build(extra: Record<string, unknown> = {}, projectKey?: string) {
  return new MemberBaselineStack(new App({ autoSynth: false, context: projectKey ? { projectKey } : {} }), 'Baseline', { initializationMode: 'foundation', orgInfraAccountId: '222222222222', env: { account: '666666666666', region: 'us-west-2' }, ...extra } as never);
}
test('member role constructor restricts its trust to the organization build without workload grants', () => {
  const stack = build(); const role = stack.node.findAll().find((n): n is CfnRole => n instanceof CfnRole)!;
  const trust = stack.resolve(role.assumeRolePolicyDocument);
  expect(JSON.stringify(trust)).toContain('arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  expect(JSON.stringify(trust)).not.toContain('ProjectBuildRole');
  const statements = stack.node.findAll().filter((n): n is CfnPolicy => n instanceof CfnPolicy).flatMap((p) => (stack.resolve(p.policyDocument) as any).Statement);
  expect(JSON.stringify(statements)).not.toMatch(/ecr:|ec2:/);
  expect(JSON.stringify(statements)).toContain('cdk-hnb659fds-');
});
test.each([
  [{ initializationMode: undefined }, undefined],
  [{ initializationMode: 'project', buildRoleArnsByProject: { alpha: ['arn:aws:iam::222222222222:role/Build'] } }, 'alpha'],
  [{}, 'unknown'],
])('obsolete or implicit project initialization is rejected at construction', (extra, key) => expect(() => build(extra!, key)).toThrow(/mode|project|foundation/i));
