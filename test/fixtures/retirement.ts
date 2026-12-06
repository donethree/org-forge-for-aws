import { nativeContext } from './native-context.js';
import type { DeploymentTarget } from '../../lib/pipeline/deployment-manifest.js';
import type { InventoryManifest, InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { manifestTemplate, templateFingerprint } from '../../lib/inventory/manifest.js';

export function retirementFixture() {
  const f = nativeContext();
  let live: InventorySnapshot = f.context.inventory;
  const accountId = '666666666666';
  const target: DeploymentTarget = { key: `member/${accountId}/us-west-2/MemberBaselineStack`, kind: 'member', accountId, region: 'us-west-2',
    stackName: 'MemberBaselineStack', purpose: 'baseline', action: 'deactivate', projectKey: 'payments', updateOwner: 'foundation' };
  const native: OwnedStackSnapshot = { stackName: target.stackName, stackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/MemberBaselineStack/native`,
    status: 'UPDATE_COMPLETE', template: { Resources: { Role: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'OrgForgeMemberDeployRole',
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: 'sts:AssumeRole', Principal: { AWS: '*' } }] } } } } },
    tags: { 'org-forge:installation': live.manifest.installation.installationId }, outputs: {}, physicalIds: {} };
  live.manifest.targets = [target]; live.manifest.targetStates = { [target.key]: { state: 'owned' } };
  const proof = { [target.key]: { stackId: native.stackId, templateFingerprint: templateFingerprint(native.template) } };
  const receipt = { accountKey: 'project/payments/beta', state: 'pending' as const, targets: proof };
  const root = () => live.stacks.OrgForgeBootstrapStack;
  root().template.Metadata!.OrgForgeInventory = structuredClone(live.manifest);
  const events: string[] = [];
  const journal = {
    async verifySettledAccess() {},
    async loadInventory() { return structuredClone(live); },
    async persistInventory(next: InventoryManifest, expected: string) {
      if (templateFingerprint(root().template) !== expected) throw new Error('stale root fingerprint');
      root().template = manifestTemplate(root().template, next); live.manifest = structuredClone(next);
      events.push(`checkpoint:${(next as any).retirements?.[accountId]?.state}`);
    },
    async readTarget(t: DeploymentTarget) { events.push(`read:${t.key}`); return t.key === target.key ? structuredClone(native) : null; },
  };
  return { ...f, accountId, target, native, proof, receipt, events, journal, root, live: () => live,
    setLive(next: InventorySnapshot) { live = next; } };
}
