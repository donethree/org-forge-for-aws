import { expect, test } from 'vitest';
import { loadInventory, type InventoryReader } from '../lib/inventory/read-inventory.js';
import { inventorySnapshots } from './fixtures/inventory.js';

function setup() {
  const { manifest, snapshots } = inventorySnapshots();
  const reader: InventoryReader = {
    async readStack(name) { return snapshots[name] ?? null; },
    async listOwnedStackNames() { return Object.keys(snapshots); },
  };
  return { manifest, snapshots, reader };
}

test('loads historical identities only from matching native physical IDs and outputs', async () => {
  const { reader, manifest } = setup();
  const result = await loadInventory(reader, manifest.installation, 'steady');
  expect(result?.accounts['project/payments/beta'].accountId).toBe('666666666666');
  expect(result?.accounts['foundation/org-infra'].email).toBe('aws+org-infra@example.com');
});

test('only initial bootstrap may accept an absent root', async () => {
  const { reader, manifest, snapshots } = setup();
  for (const name of Object.keys(snapshots)) delete snapshots[name];
  expect(await loadInventory(reader, manifest.installation, 'bootstrap')).toBeNull();
  await expect(loadInventory(reader, manifest.installation, 'steady')).rejects.toThrow(/missing.*root|root.*missing/i);
});

test.each([
  ['in progress', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.status = 'UPDATE_IN_PROGRESS'; }],
  ['rolled back', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.status = 'UPDATE_ROLLBACK_COMPLETE'; }],
  ['lost owned child', (s: any) => { delete s.snapshots.OrgForgeProjectPaymentsStack; }],
  ['foreign installation tag', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.tags['org-forge:installation'] = 'foreign'; }],
  ['missing manifest', (s: any) => { delete s.snapshots.OrgForgeBootstrapStack.template.Metadata.OrgForgeInventory; }],
  ['blank output', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.outputs.BetaAccountId = ''; }],
  ['different physical ID', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.physicalIds.BetaAccountC789 = '777777777777'; }],
  ['different account properties', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.template.Resources.BetaAccountC789.Properties.Email = 'other@example.com'; }],
  ['wrong resource type', (s: any) => { s.snapshots.OrgForgeProjectPaymentsStack.template.Resources.BetaAccountC789.Type = 'AWS::IAM::Role'; }],
])('refuses corrupt or unavailable authority: %s', async (_, corrupt) => {
  const s = setup(); corrupt(s);
  await expect(loadInventory(s.reader, s.manifest.installation, 'steady')).rejects.toThrow();
});

test('caller organization and original region/name must match deployed installation', async () => {
  const { reader, manifest } = setup();
  await expect(loadInventory(reader, { ...manifest.installation, organizationId: 'o-foreign' }, 'steady')).rejects.toThrow(/installation/i);
  await expect(loadInventory(reader, { ...manifest.installation, homeRegion: 'eu-west-1' }, 'steady')).rejects.toThrow(/account\/region|installation/i);
});

test('bootstrap cannot recreate a missing root when its tagged child inventory survives', async () => {
  const s = setup();
  delete s.snapshots.OrgForgeBootstrapStack;
  await expect(loadInventory(s.reader, s.manifest.installation, 'bootstrap')).rejects.toThrow(/missing root/i);
});

test('missing pending child remains recoverable with its original intent', async () => {
  const s: any = setup();
  s.manifest.stacks.OrgForgeProjectPaymentsStack = {
    state: 'pending', template: s.snapshots.OrgForgeProjectPaymentsStack.template, accountKeys: ['project/payments/beta'],
  };
  delete s.manifest.accounts['project/payments/beta'].accountId;
  delete s.snapshots.OrgForgeProjectPaymentsStack;
  const result = await loadInventory(s.reader, s.manifest.installation, 'steady');
  expect(result?.manifest.stacks.OrgForgeProjectPaymentsStack.state).toBe('pending');
  expect(result?.accounts['project/payments/beta'].accountId).toBeUndefined();
});

test('a pending child already created is discovered rather than scheduled for duplicate creation', async () => {
  const s: any = setup();
  s.manifest.stacks.OrgForgeProjectPaymentsStack.state = 'pending';
  s.manifest.stacks.OrgForgeProjectPaymentsStack.template = s.snapshots.OrgForgeProjectPaymentsStack.template;
  delete s.manifest.accounts['project/payments/beta'].accountId;
  expect((await loadInventory(s.reader, s.manifest.installation, 'steady'))?.accounts['project/payments/beta'].accountId)
    .toBe('666666666666');
});

test('permission errors propagate and unexpected tagged owned stacks require recovery', async () => {
  const s = setup();
  await expect(loadInventory({ ...s.reader, async readStack() { throw new Error('AccessDenied'); } }, s.manifest.installation, 'bootstrap'))
    .rejects.toThrow('AccessDenied');
  await expect(loadInventory({ ...s.reader, async listOwnedStackNames() { return ['OrgForgeUnexpected']; } }, s.manifest.installation, 'steady'))
    .rejects.toThrow(/unregistered/i);
});

test('an owned stack with planned account addition still fails closed if the stack disappears', async () => {
  const s: any = setup();
  s.manifest.accounts['project/payments/prod'] = {
    key: 'project/payments/prod', kind: 'project', projectKey: 'payments', envKey: 'prod',
    stackName: 'OrgForgeProjectPaymentsStack', logicalId: 'ProdAccount', outputKey: 'ProdAccountId',
    accountName: 'payments-prod', email: 'prod@example.com',
  };
  const intent = structuredClone(s.snapshots.OrgForgeProjectPaymentsStack.template);
  intent.Resources.ProdAccount = { Type: 'AWS::Organizations::Account', Properties: { AccountName: 'payments-prod', Email: 'prod@example.com' } };
  s.manifest.stacks.OrgForgeProjectPaymentsStack.template = intent;
  s.manifest.stacks.OrgForgeProjectPaymentsStack.accountKeys.push('project/payments/prod');
  const loaded = await loadInventory(s.reader, s.manifest.installation, 'steady');
  expect(loaded?.accounts['project/payments/prod'].accountId).toBeUndefined();
  delete s.snapshots.OrgForgeProjectPaymentsStack;
  await expect(loadInventory(s.reader, s.manifest.installation, 'steady')).rejects.toThrow(/missing owned/i);
});
