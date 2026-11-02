import { expect, test } from 'vitest';
import { verifyManifestStacks } from '../lib/pipeline/verify.js';
import type { DeploymentManifest, DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';

const installationId = 'org-forge:111111111111:o-example';
const targets: DeploymentTarget[] = ['222222222222', '333333333333'].map((accountId, n) => ({ key: `member/${accountId}/${n ? 'eu-west-1' : 'us-west-2'}/Shared`,
  kind: 'member', accountId, region: n ? 'eu-west-1' : 'us-west-2', stackName: 'Shared', purpose: 'source', action: 'deploy', updateOwner: 'foundation' }));
const manifest: DeploymentManifest = { installationId, identityWork: 'none', targets };
function snapshot(t: DeploymentTarget): OwnedStackSnapshot {
  return { stackName: t.stackName, stackId: `arn:aws:cloudformation:${t.region}:${t.accountId}:stack/${t.stackName}/native`, status: 'UPDATE_COMPLETE',
    template: { Resources: { Repo: { Type: 'AWS::CodeCommit::Repository' } } }, outputs: {}, physicalIds: {}, tags: { 'org-forge:installation': installationId } };
}
test('native presence uses every manifest coordinate and does not require outputs on a healthy stack', async () => {
  const read: string[] = [];
  expect(await verifyManifestStacks({ async readTarget(t) { read.push(t.key); return snapshot(t); } }, manifest)).toEqual({ ok: true, failures: [] });
  expect(read).toEqual(targets.map((t) => t.key));
});
test.each(['missing', 'denied', 'foreign', 'active-dormant'])('native presence refuses %s rather than reporting readiness', async (condition) => {
  const deployment = { ...manifest, targets: [{ ...targets[0], action: condition === 'active-dormant' ? 'deactivate' as const : 'deploy' as const }] };
  const result = await verifyManifestStacks({ async readTarget(t) {
    if (condition === 'missing') return null;
    if (condition === 'denied') throw new Error('AccessDenied');
    const s = snapshot(t);
    if (condition === 'foreign') s.tags['org-forge:installation'] = 'foreign';
    if (condition === 'active-dormant') s.template.Resources.Rule = { Type: 'AWS::Events::Rule', Properties: { State: 'ENABLED' } };
    return s;
  } }, deployment);
  expect(result.ok).toBe(false);
  expect(result.failures).toHaveLength(1);
});
test('a delete action requires verified absence', async () => {
  const t: DeploymentTarget = { key: 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack', kind: 'management', accountId: '111111111111',
    region: 'us-west-2', stackName: 'OrgForgeAccessAssignmentsStack', purpose: 'assignments', action: 'delete', updateOwner: 'foundation' };
  expect((await verifyManifestStacks({ async readTarget() { return null; } }, { ...manifest, targets: [t] })).ok).toBe(true);
  expect((await verifyManifestStacks({ async readTarget() { return snapshot(t); } }, { ...manifest, targets: [t] })).ok).toBe(false);
});
