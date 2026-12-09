import { expect, test, vi } from 'vitest';
import { reconcileScps, guardScpChanges } from '../lib/policies/apply.js';
import { LEGACY_SCP_STACK, scpBundleStackName } from '../lib/policies/scp-names.js';
import type { ScpStackDelta } from '../lib/policies/plan.js';
import { ROOT_INVENTORY_STACK, type InventoryManifest } from '../lib/inventory/types.js';
import { planFixture } from './fixtures/scp-plan.js';
import { root, payments } from './fixtures/scp-evidence.js';

function fixture() {
  const { config, evidence } = planFixture();
  config.security.scps = ['deny-gpu-instances'];
  const extra = { id: 'p-external00', name: 'ExistingBaseline', awsManaged: false };
  const policies = evidence.policies as Map<string, typeof extra>;
  const observed = evidence.observed as Map<string, { document: Record<string, unknown>; targets: string[] }>;
  const direct = evidence.direct as Map<string, string[]>;
  policies.set(extra.id, extra);
  observed.set(extra.id, { targets: [root], document: { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: ['organizations:LeaveOrganization', 'account:CloseAccount'], Resource: '*' }] } });
  direct.get(root)!.push(extra.id);
  const information = { config, baseline: { Resources: {}, Outputs: { AdoptedBaselinePolicyId: { Value: extra.id } } }, baselinePolicyId: extra.id };
  const apply = (change: ScpStackDelta) => {
    const { stackName, template } = change;
    const { installation } = evidence.inventory.manifest;
    const physicalIds: Record<string, string> = {};
    for (const [logical, resource] of Object.entries(template.Resources)) {
      const id = `p-${logical.toLowerCase()}-${change.target.id}`.replaceAll('-', '_').replace(/^p_/, 'p-');
      physicalIds[logical] = id;
      const props = resource.Properties!;
      policies.set(id, { id, name: props.Name as string, awsManaged: false });
      observed.set(id, { document: typeof props.Content === 'string' ? JSON.parse(props.Content) : props.Content, targets: props.TargetIds as string[] });
      const list = direct.get(change.target.id)!.filter((old) => old !== id);
      direct.set(change.target.id, (props.TargetIds as string[]).length ? [...list, id].sort() : list);
    }
    evidence.inventory.stacks[stackName] = { stackName, stackId: `arn:aws:cloudformation:${installation.homeRegion}:${installation.managementAccountId}:stack/${stackName}/stack-uuid`,
      status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': installation.installationId }, outputs: {}, template: structuredClone(template), physicalIds };
  };
  const deps = { readEvidence: vi.fn(async () => structuredClone(evidence)),
    readRoot: vi.fn(async () => structuredClone(evidence.inventory.stacks[ROOT_INVENTORY_STACK])),
    persistInventory: vi.fn(async (manifest: InventoryManifest) => { evidence.inventory.manifest = structuredClone(manifest); }),
    deploy: vi.fn(async (change: ScpStackDelta, _proof?: unknown, beforeExecute?: () => Promise<void>) => { await beforeExecute?.(); apply(change); }),
  };
  return { config, evidence, deps, information, apply };
}

test('only Reconcile can attach and detach; an unchanged rerun has no native policy operations', async () => {
  const { config, deps, evidence, information } = fixture();
  await expect(reconcileScps(information, deps, false)).rejects.toThrow(/Reconcile/);
  expect(deps.deploy).not.toHaveBeenCalled();
  expect(deps.persistInventory).not.toHaveBeenCalled();
  await reconcileScps(information, deps, true);
  expect(deps.deploy.mock.calls.map(([c]) => c.stackName)).toEqual([LEGACY_SCP_STACK, scpBundleStackName('project/payments')]);
  const oldGpu = structuredClone(evidence.inventory.stacks[LEGACY_SCP_STACK].physicalIds);
  deps.deploy.mockClear(); deps.persistInventory.mockClear();
  await reconcileScps(information, deps, true);
  await reconcileScps(information, deps, false);
  expect(deps.deploy).not.toHaveBeenCalled();
  expect(deps.persistInventory).not.toHaveBeenCalled();
  config.security.scps = [];
  await expect(reconcileScps(information, deps, false)).rejects.toThrow(/Reconcile/);
  expect(deps.deploy).not.toHaveBeenCalled();
  await reconcileScps(information, deps, true);
  expect(evidence.inventory.stacks[LEGACY_SCP_STACK].physicalIds).toEqual(oldGpu);
  expect(evidence.inventory.stacks[LEGACY_SCP_STACK].template.Resources.DenyGpuInstances.Properties?.TargetIds).toEqual([]);
});

test('concurrent attachment or membership drift before a write blocks deployment', async () => {
  const { deps, evidence, information } = fixture();
  deps.readEvidence.mockImplementationOnce(async () => {
    const before = structuredClone(evidence);
    (evidence.direct as Map<string, string[]>).set(payments, [...evidence.direct.get(payments)!, 'p-manual']);
    return before;
  });
  await expect(reconcileScps(information, deps, true)).rejects.toThrow(/drift|changed/);
  expect(deps.deploy).not.toHaveBeenCalled();
});

test.each(['Organizations only', 'native and Organizations'])('does not restore an emergency detach (%s)', async (mode) => {
  const { deps, evidence, information } = fixture();
  await reconcileScps(information, deps, true);
  deps.deploy.mockClear(); deps.persistInventory.mockClear();
  const stack = evidence.inventory.stacks[LEGACY_SCP_STACK];
  const policyId = stack.physicalIds.DenyGpuInstances;
  evidence.observed.get(policyId)!.targets = [];
  (evidence.direct as Map<string, string[]>).set(root, evidence.direct.get(root)!.filter((id) => id !== policyId));
  if (mode === 'native and Organizations') stack.template.Resources.DenyGpuInstances.Properties!.TargetIds = [];
  await expect(reconcileScps(information, deps, true)).rejects.toThrow(/drift|verified SCP state/);
  expect(deps.deploy).not.toHaveBeenCalled();
  expect(deps.persistInventory).not.toHaveBeenCalled();
});

test.each(['create', 'update'])('rechecks evidence after change-set preparation, before executing %s', async (operation) => {
  const { deps, evidence, information, apply, config } = fixture();
  if (operation === 'update') {
    await reconcileScps(information, deps, true);
    config.security.scps = [];
  }
  const execute = vi.fn(apply);
  deps.deploy.mockImplementationOnce(async (change, _, beforeExecute) => {
    evidence.hierarchy.accounts.push({ id: '888888888888', parentId: payments });
    await beforeExecute?.();
    execute(change);
  });
  await expect(reconcileScps(information, deps, true)).rejects.toThrow(/drift/);
  expect(execute).not.toHaveBeenCalled();
});

test('rereads the exact root checkpoint after the final Organizations checks', async () => {
  const { deps, evidence, information } = fixture();
  deps.readRoot.mockImplementationOnce(async () => ({ ...evidence.inventory.stacks[ROOT_INVENTORY_STACK],
    template: { ...evidence.inventory.stacks[ROOT_INVENTORY_STACK].template, Metadata: { ConcurrentChange: true } } }));
  await expect(reconcileScps(information, deps, true)).rejects.toThrow(/checkpoint.*drift/);
  expect(evidence.inventory.stacks[LEGACY_SCP_STACK]).toBeUndefined();
});

test('recognizes exact post-state after interruption and resumes only the remaining stack', async () => {
  const { deps, apply, information } = fixture();
  deps.deploy.mockImplementationOnce(async (change) => { apply(change); throw new Error('interrupted'); });
  await expect(reconcileScps(information, deps, true)).rejects.toThrow('interrupted');
  deps.deploy.mockClear();
  await reconcileScps(information, deps, true);
  expect(deps.deploy.mock.calls.map(([c]) => c.stackName)).toEqual([scpBundleStackName('project/payments')]);
});

test('change sets cannot remove, replace, or touch a different SCP', () => {
  const prior = { Resources: { DenyGpuInstances: { Type: 'AWS::Organizations::Policy', Properties: { TargetIds: [root] } } } };
  const wanted = { Resources: { DenyGpuInstances: { Type: 'AWS::Organizations::Policy', Properties: { TargetIds: [] } } } };
  const resource = { ResourceType: 'AWS::Organizations::Policy', LogicalResourceId: 'DenyGpuInstances', PhysicalResourceId: 'p-legacygpu' };
  const guard = guardScpChanges(prior, wanted, { DenyGpuInstances: 'p-legacygpu' });
  expect(() => guard([{ ...resource, Action: 'Modify', Replacement: 'False' }])).not.toThrow();
  expect(() => guard([{ ...resource, Action: 'Modify', Replacement: 'Conditional' }])).toThrow(/unsafe/);
  expect(() => guard([{ ...resource, Action: 'Remove' }])).toThrow(/unsafe/);
  expect(() => guard([{ ...resource, Action: 'Modify', LogicalResourceId: 'BaselineLeaveClose', Replacement: 'False' }])).toThrow(/unsafe/);
});
