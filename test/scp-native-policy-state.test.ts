import { expect, test } from 'vitest';
import { projectLegacyScps, readNativeScpState, renderScpStack } from '../lib/policies/native-policy-state.js';
import { compileScpTarget } from '../lib/policies/compiler.js';
import { packScpTarget } from '../lib/policies/bundles.js';
import { GPU_INSTANCES_SCP } from '../lib/policies/scp-content.js';
import { LEGACY_SCP_STACK } from '../lib/policies/scp-names.js';
import type { ScpEvidence, ScpTarget } from '../lib/policies/evidence.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { scpFixture, root } from './fixtures/scp-evidence.js';

const nativeRoot: ScpTarget = { key: 'root', id: root, parentId: null, accounts: [] };
const adopted = { Resources: {}, Outputs: { AdoptedBaselinePolicyId: { Value: 'p-external' } } };
const baseline = { Type: 'AWS::Organizations::Policy', Properties: { Name: 'OrgForgeBaselineLeaveClose', TargetIds: [root] } };

test('a selection clear leaves the legacy logical and physical resources in place and only detaches', () => {
  const evidence = legacyEvidence();
  const old = evidence.inventory.stacks[LEGACY_SCP_STACK];
  const native = readNativeScpState(evidence);
  const delta = packScpTarget({ compiled: compileScpTarget(nativeRoot, []), before: native.get('root')!,
    usage: { directIds: evidence.direct.get(root)!, totalPolicies: evidence.policies.size } });
  const next = projectLegacyScps({ Resources: { BaselineLeaveClose: baseline } }, delta, old);
  expect(next.Resources.BaselineLeaveClose).toEqual(baseline);
  expect(next.Resources.OriginalGpuLogicalId).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { Name: 'OrgForgeDenyGpuInstances', Content: GPU_INSTANCES_SCP, TargetIds: [] } });
  expect(delta.after[0]).toMatchObject({ policyId: 'p-legacygpu', logicalId: 'OriginalGpuLogicalId' });
  expect(projectLegacyScps({ Resources: { BaselineLeaveClose: baseline } }, undefined, old).Resources.OriginalGpuLogicalId).toEqual(old.template.Resources.OriginalGpuLogicalId);
});

test('an external baseline is not an owned resource; root legacy options still render with their original logical IDs', () => {
  const delta = packScpTarget({ compiled: compileScpTarget(nativeRoot, ['deny-unencrypted-s3-uploads']), before: [], usage: { directIds: ['p-external'], totalPolicies: 1 } });
  expect(projectLegacyScps(adopted, undefined, undefined)).toEqual(adopted);
  const next = projectLegacyScps(adopted, delta, undefined);
  expect(next.Outputs).toEqual(adopted.Outputs);
  expect(Object.keys(next.Resources)).toEqual(['DenyUnencryptedS3']);
  expect(next.Resources.DenyUnencryptedS3.Properties?.TargetIds).toEqual([root]);
});

test.each(['no registration', 'manual attach', 'edited body', 'another physical policy'])(
  'rejects live/native divergence before planning (%s)', (kind) => {
    const evidence = legacyEvidence();
    if (kind === 'no registration') delete evidence.inventory.manifest.stacks[LEGACY_SCP_STACK];
    if (kind === 'manual attach') evidence.observed.get('p-legacygpu')!.targets = ['ou-demo-payments1'];
    if (kind === 'edited body') evidence.observed.get('p-legacygpu')!.document = { Version: '2012-10-17', Statement: [] };
    if (kind === 'another physical policy') evidence.inventory.stacks[LEGACY_SCP_STACK].physicalIds.OriginalGpuLogicalId = 'p-replace0';
    expect(() => readNativeScpState(evidence)).toThrow(/SCP|policy/i);
  });

test('root and project shard templates pin scope and never render empty native resources', () => {
  const { installation } = scpFixture();
  const usage = { directIds: ['p-external'], totalPolicies: 1 };
  expect(renderScpStack(packScpTarget({ compiled: compileScpTarget(nativeRoot, []), before: [], usage }), installation)).toBeUndefined();
  const project = { key: 'project/payments', id: 'ou-demo-payments1', parentId: 'ou-demo-applications', accounts: [] } as const;
  const delta = packScpTarget({ compiled: compileScpTarget(project, ['identity.deny-iam-user-create']), before: [], usage });
  expect(renderScpStack(delta, installation)).toMatchObject({ Metadata: { OrgForgeScpCatalog: { key: project.key, targetId: project.id } },
    Resources: { ScpBundle1: { DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', Properties: { TargetIds: [project.id] } } } });
});

function legacyEvidence() {
  const { inventory, installation, live } = scpFixture();
  const template: CfnTemplate = { Resources: { BaselineLeaveClose: baseline, OriginalGpuLogicalId: {
    Type: 'AWS::Organizations::Policy', Properties: { Name: 'OrgForgeDenyGpuInstances', Content: GPU_INSTANCES_SCP,
      Type: 'SERVICE_CONTROL_POLICY', TargetIds: [root], Description: 'Legacy' },
  } } };
  inventory.stacks[LEGACY_SCP_STACK] = { stackName: LEGACY_SCP_STACK,
    stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${LEGACY_SCP_STACK}/native`, status: 'UPDATE_COMPLETE',
    physicalIds: { OriginalGpuLogicalId: 'p-legacygpu' }, outputs: {}, tags: { 'org-forge:installation': installation.installationId }, template };
  inventory.manifest.stacks[LEGACY_SCP_STACK] = { state: 'owned', accountKeys: [] };
  return { inventory, hierarchy: live, targets: new Map([['root' as const, nativeRoot]]), direct: new Map([[root, ['p-legacygpu', 'p-external']]]),
    policies: new Map([['p-legacygpu', { id: 'p-legacygpu', name: 'OrgForgeDenyGpuInstances', awsManaged: false }],
      ['p-external', { id: 'p-external', name: 'ManualBaseline', awsManaged: false }]]),
    observed: new Map([['p-legacygpu', { document: GPU_INSTANCES_SCP as Record<string, unknown>, targets: [root] }]]) } satisfies ScpEvidence;
}
