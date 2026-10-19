import { expect, test } from 'vitest';
import { applyInventoryTopology } from '../lib/inventory/apply-topology.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot, type CfnTemplate } from '../lib/inventory/types.js';
import { loadInventory } from '../lib/inventory/read-inventory.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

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
  const { manifest, snapshots } = inventorySnapshots();
  snapshots.OrgForgeBootstrapStack.outputs = { ...snapshots.OrgForgeBootstrapStack.outputs,
    RootId: 'r-example', InfrastructureOuId: 'ou-example-infra', ApplicationsOuId: 'ou-example-apps' };
  const config = validateOrganizationConfig({ ...example, projects: [], identity: { ...example.identity, enabled: false },
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false }, images: { ...example.foundation.images, enabled: false } } });
  const states = { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE' };
  const persisted: string[] = [];
  const result = await runPhase2({
    async loadInventory() { return { manifest: parseInventoryManifest(snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory),
      stacks: snapshots, accounts: parseInventoryManifest(manifest).accounts, accountStates: states }; },
    async persistInventory(next) { snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = structuredClone(next); },
    async deployInventoryStack(input) { snapshots[input.stackName].template = JSON.parse(input.templateBody); },
    async preflight() { return { ok: true, warnings: [], failures: [] }; },
    async checkStable() { throw new Error('Git must not be queried in CODE_ZIP'); },
    synthStacks() { return []; },
    async deploy() { throw new Error('legacy batch deployment must not be used'); },
    async discover() { return { organizationId: 'o-example', rootId: 'r-example', instances: [] }; },
    async persist(generated) { persisted.push(generated.managementAccountId); }, async init() { return {}; },
  }, { config, previous: { managementAccountId: '999999999999', organizationId: 'o-stale', homeRegion: 'wrong', rootId: 'r-stale',
    ouIds: { infrastructure: '', applications: '' }, accountIds: { orgInfra: '', source: '' }, identityCenter: { instanceArn: '', identityStoreId: '' } } });
  expect(result.managementAccountId).toBe('111111111111');
  expect(result.accountIds.orgInfra).toBe('222222222222');
  expect(persisted).toEqual(['111111111111']);
});
