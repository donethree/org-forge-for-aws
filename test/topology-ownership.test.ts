import { expect, test } from 'vitest';
import { applyInventoryTopology } from '../lib/inventory/apply-topology.js';
import { loadInventory } from '../lib/inventory/read-inventory.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../lib/inventory/types.js';
import type { DeployTemplateInput } from '../lib/pipeline/deploy-topology.js';
import { inventorySnapshots } from './fixtures/inventory.js';

const name = 'OrgForgeBillingStack';
function fixture() {
  const { manifest, snapshots } = inventorySnapshots();
  const events: string[] = [];
  const inputs: DeployTemplateInput[] = [];
  const desired = { Resources: { Budget: { Type: 'AWS::Budgets::Budget', Properties: { Budget: { BudgetName: 'new-budget' } } } } };
  const native = (): OwnedStackSnapshot => ({ stackName: name, stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/native`,
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': manifest.installation.installationId },
    template: { Resources: { Prior: { Type: 'AWS::Budgets::Budget' } } }, physicalIds: {}, outputs: {} });
  const reader = { async readStack(key: string) { return snapshots[key] ?? null; },
    async listOwnedStackNames() { return Object.values(snapshots).filter((s) => s.tags['org-forge:installation'] === manifest.installation.installationId).map((s) => s.stackName); } };
  const deps = {
    readStack: reader.readStack,
    async loadInventory() { return (await loadInventory(reader, manifest.installation, 'steady'))!; },
    async persistInventory(next: InventoryManifest) { events.push('checkpoint'); snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = structuredClone(next); },
    synthesize(live: InventorySnapshot) { return { templates: { [name]: desired }, identities: Object.values(live.accounts), active: [] }; },
    async deploy(input: DeployTemplateInput) { events.push('deploy');
      inputs.push(input);
      snapshots[name] = { ...native(), template: JSON.parse(input.templateBody) };
    },
  };
  const register = (state: 'pending' | 'owned') => {
    const current = parseInventoryManifest(snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory);
    current.stacks[name] = { state, accountKeys: [], ...(state === 'pending' ? { template: desired } : {}) };
    snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = current;
  };
  return { deps, snapshots, events, inputs, native, desired, register };
}

test.each(['foreign', 'missing'])('candidate with %s ownership refuses before journal mutation', async (tag) => {
  const f = fixture(); f.snapshots[name] = f.native();
  f.snapshots[name].tags = tag === 'missing' ? {} : { 'org-forge:installation': 'foreign-installation' };
  await expect(applyInventoryTopology(f.deps)).rejects.toThrow(/ownership|collision|foreign/i);
  expect(f.events).toEqual([]);
});
test('unregistered same-installation candidate is not adopted', async () => {
  const f = fixture(); f.snapshots[name] = f.native();
  await expect(applyInventoryTopology(f.deps)).rejects.toThrow(/unregistered|ownership|collision/i);
  expect(f.events).toEqual([]);
});
test('registered owned update carries verified identity through its deploy callback', async () => {
  const f = fixture(); f.snapshots[name] = f.native(); f.register('owned');
  const live = await applyInventoryTopology(f.deps);
  expect(f.events).toEqual(['checkpoint', 'deploy', 'checkpoint']);
  expect(live.manifest.stacks[name].state).toBe('owned');
  expect(f.inputs[0].ownership?.expectedStackId).toBe(f.native().stackId);
});
test('new absent target records creation intent before deploying', async () => {
  const f = fixture();
  const live = await applyInventoryTopology(f.deps);
  expect(f.events).toEqual(['checkpoint', 'deploy', 'checkpoint']);
  expect(live.manifest.stacks[name].state).toBe('owned');
  expect(f.inputs[0].ownership?.expectedStackId).toBeNull();
});
test('successful pending creation is recovered without a second deploy', async () => {
  const f = fixture(); f.register('pending'); f.snapshots[name] = { ...f.native(), template: f.desired };
  const live = await applyInventoryTopology(f.deps);
  expect(f.events).toEqual(['checkpoint']);
  expect(live.manifest.stacks[name].state).toBe('owned');
});

test('pending creation never authorizes updating a same-installation collision with a different template', async () => {
  const f = fixture(); f.register('pending'); f.snapshots[name] = f.native();
  await expect(applyInventoryTopology(f.deps)).rejects.toThrow(/pending.*creation|creation.*intent|recovery/i);
  expect(f.events).toEqual([]);
});

test('retry after checkpoint but before an owned update keeps the original stack identity', async () => {
  const f = fixture(); f.snapshots[name] = f.native(); f.register('owned');
  const deploy = f.deps.deploy;
  let interrupted = true;
  f.deps.deploy = async (input) => {
    if (interrupted) { interrupted = false; throw new Error('interrupted before native UPDATE'); }
    await deploy(input);
  };
  await expect(applyInventoryTopology(f.deps)).rejects.toThrow('interrupted before native UPDATE');
  expect(f.snapshots[name].template).toEqual(f.native().template);
  const live = await applyInventoryTopology(f.deps);
  expect(f.inputs[0].ownership.expectedStackId).toBe(f.native().stackId);
  expect(live.stacks[name].stackId).toBe(f.native().stackId);
  expect(live.manifest.stacks[name].template).toBeUndefined();
});
