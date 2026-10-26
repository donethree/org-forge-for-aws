import { expect, test } from 'vitest';
import { applyInventoryTopology } from '../lib/inventory/apply-topology.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot, type CfnTemplate } from '../lib/inventory/types.js';
import { loadInventory } from '../lib/inventory/read-inventory.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { sharingMemory } from './fixtures/sharing-memory.js';

function setup(crash = false) {
  const { manifest, snapshots } = inventorySnapshots();
  const template: CfnTemplate = { Resources: { LedgerAccount: { Type: 'AWS::Organizations::Account',
    Properties: { AccountName: 'ledger-beta', Email: 'ledger@example.com' }, DeletionPolicy: 'Retain' } },
    Outputs: { LedgerAccountId: { Value: { 'Fn::GetAtt': ['LedgerAccount', 'AccountId'] } } } };
  const identity = { key: 'project/ledger/beta', kind: 'project' as const, projectKey: 'ledger', envKey: 'beta',
    stackName: 'OrgForgeProjectLedgerStack', logicalId: 'LedgerAccount', outputKey: 'LedgerAccountId',
    accountName: 'ledger-beta', email: 'ledger@example.com' };
  const events: string[] = [];
  let creates = 0;
  const reader = { async readStack(name: string) { return snapshots[name] ?? null; },
    async listOwnedStackNames() { return Object.keys(snapshots); } };
  const deps = {
    async loadInventory(): Promise<InventorySnapshot> { return (await loadInventory(reader, manifest.installation, 'steady'))!; },
    async persistInventory(next: InventoryManifest) {
      events.push(`checkpoint:${next.stacks.OrgForgeProjectLedgerStack?.state ?? 'none'}`);
      snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = structuredClone(next);
    },
    synthesize(inventory: InventorySnapshot) { return { templates: { OrgForgeProjectLedgerStack: template },
      identities: [...Object.values(inventory.accounts), identity], active: [] }; },
    async deploy(input: { stackName: string; templateBody: string; tags: Record<string, string> }) {
      expect(input.tags['org-forge:installation']).toBe('org-forge:111111111111:o-example');
      const current = parseInventoryManifest(snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory);
      expect(current.stacks[input.stackName]).toBeDefined();
      events.push(`deploy:${input.stackName}`);
      if (!snapshots[input.stackName]) creates++;
      snapshots[input.stackName] = { ...snapshots.OrgForgeProjectPaymentsStack, stackName: input.stackName,
        stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${input.stackName}/fixture`,
        template: JSON.parse(input.templateBody), outputs: { LedgerAccountId: '777777777777' }, physicalIds: { LedgerAccount: '777777777777' } };
      if (crash) { crash = false; throw new Error('process interrupted after native account creation'); }
    },
  };
  return { deps, events, snapshots, creates: () => creates };
}

test('checkpoints planned identity before native creation and verified ownership after it', async () => {
  const s = setup();
  const result = await applyInventoryTopology(s.deps);
  expect(s.events.indexOf('checkpoint:pending')).toBeLessThan(s.events.indexOf('deploy:OrgForgeProjectLedgerStack'));
  expect(s.events.at(-1)).toBe('checkpoint:owned');
  expect(result.accounts['project/ledger/beta'].accountId).toBe('777777777777');
});

test('fresh retry discovers account created before process failure instead of recreating it', async () => {
  const s = setup(true);
  await expect(applyInventoryTopology(s.deps)).rejects.toThrow(/interrupted/);
  const result = await applyInventoryTopology(s.deps);
  expect(s.creates()).toBe(1);
  expect(result.manifest.stacks.OrgForgeProjectLedgerStack.state).toBe('owned');
});

test('pipeline native path ignores stale generated IDs and never asks Git for authority', async () => {
  const f = nativePhase2Fixture();
  const result = await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks,
    previous: { managementAccountId: '999999999999', organizationId: 'o-stale', homeRegion: 'wrong', rootId: 'r-stale',
    ouIds: { infrastructure: '', applications: '' }, accountIds: { orgInfra: '', source: '' }, identityCenter: { instanceArn: '', identityStoreId: '' } } });
  expect(result.managementAccountId).toBe('111111111111');
  expect(result.accountIds.orgInfra).toBe('222222222222');
  expect(f.persisted.every((context: any) => context.generated.managementAccountId === '111111111111')).toBe(true);
});

test.each(['project', 'foundation'])('retry resumes a checkpointed %s account addition after a crash before native UPDATE', async (kind) => {
  const f = nativePhase2Fixture();
  if (kind === 'foundation') f.config.foundation.dns.enabled = true;
  const memory = sharingMemory([]);
  const run = () => runPhase2({ ...f.deps, imagesEc2: async () => ({ describeRequested: async () => [],
    discoverManaged: async () => [], writer: memory.writer }) }, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  await run();
  const owner = kind === 'project' ? 'OrgForgeProjectPaymentsStack' : 'OrgForgeFoundationStack';
  const before = structuredClone(f.native.get(`management/111111111111/us-west-2/${owner}`)!);
  if (kind === 'project') {
    f.config.projects[0].environments.prod = { enabled: true, accountName: 'payments-prod', email: 'aws+payments-prod@example.com' };
    f.config.projects[0].pipeline.requireProductionApproval = true;
  } else f.config.foundation.images.enabled = true;
  const deploy = f.deps.deployInventoryStack;
  let crash = true;
  f.deps.deployInventoryStack = async (input) => {
    if (input.stackName === owner && crash) { crash = false; throw new Error('crash before native UPDATE'); }
    await deploy(input);
  };
  await expect(run()).rejects.toThrow('crash before native UPDATE');
  const checkpoint = await f.loadNative();
  expect(checkpoint.manifest.stacks[owner].state).toBe('owned');
  expect(f.native.get(`management/111111111111/us-west-2/${owner}`)!.template).toEqual(before.template);
  const pendingKey = kind === 'project' ? 'project/payments/prod' : 'foundation/images';
  expect(checkpoint.accounts[pendingKey].accountId).toBeUndefined();
  const result = await run();
  expect(kind === 'project' ? result.accountIds.projects!.payments.prod : result.accountIds.images).toMatch(/^\d{12}$/);
  const after = await f.loadNative();
  expect(after.manifest.stacks[owner].state).toBe('owned');
  expect(after.manifest.stacks[owner].template).toBeUndefined();
  for (const [id, physical] of Object.entries(before.physicalIds)) expect(after.stacks[owner].physicalIds[id]).toBe(physical);
});
