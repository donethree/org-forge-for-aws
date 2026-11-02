import { expect, test } from 'vitest';
import { verifyManifestStacks } from '../lib/pipeline/verify.js';
import type { DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';

test.each(['wrong-arn-path', 'inline-allow', 'foreign-management-coordinate'])('native verification refuses %s even with zero outputs and a healthy status', async (damage) => {
  const t: DeploymentTarget = { key: 'member/666666666666/us-west-2/MemberBaselineStack', kind: 'member', accountId: '666666666666', region: 'us-west-2', stackName: 'MemberBaselineStack', purpose: 'baseline', action: 'deactivate', updateOwner: 'foundation' };
  if (damage === 'foreign-management-coordinate') { t.kind = 'management'; t.key = 'management/666666666666/us-west-2/MemberBaselineStack'; }
  const native: OwnedStackSnapshot = { stackName: t.stackName, stackId: `arn:aws:cloudformation:us-west-2:666666666666:${damage === 'wrong-arn-path' ? 'wrong-path' : 'stack'}/${t.stackName}/native`, status: 'UPDATE_COMPLETE', outputs: {}, physicalIds: {}, tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' },
    template: { Resources: { Deploy: { Type: 'AWS::IAM::Role', Properties: { AssumeRolePolicyDocument: { Statement: [{ Effect: 'Deny', Principal: '*', Action: 'sts:AssumeRole' }] },
      ...(damage === 'inline-allow' ? { Policies: [{ PolicyName: 'Active', PolicyDocument: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }] } : {}) } } } } };
  expect((await verifyManifestStacks({ async readTarget() { return native; } }, { installationId: 'org-forge:111111111111:o-example', identityWork: 'none', targets: [t] })).ok).toBe(false);
});
