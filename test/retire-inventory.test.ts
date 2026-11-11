import { expect, test, vi } from 'vitest';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { inventoryFixture } from './fixtures/inventory.js';
import { retirementFixture } from './fixtures/retirement.js';

function fixture() {
  const manifest = parseInventoryManifest(inventoryFixture());
  const inventory: InventorySnapshot = { manifest, accounts: manifest.accounts, stacks: {} };
  const deps = {
    ...retirementFixture().journal,
    getCallerAccountId: async () => '111111111111', getOrganizationId: async () => 'o-example',
    listAccountIds: async () => ['444444444444', '888888888888'], describeAccount: vi.fn().mockResolvedValue({ status: 'CLOSED' }),
    closeAccount: vi.fn().mockResolvedValue(undefined),
  };
  return { inventory, deps };
}

test('disabled historical foundation accounts remain protected even when the account is already closed', async () => {
  const { inventory, deps } = fixture();
  inventory.accounts['foundation/dns'] = { key: 'foundation/dns', kind: 'foundation', stackName: 'OrgForgeFoundationStack',
    logicalId: 'DnsAccount', outputKey: 'DnsAccountId', accountName: 'dns', email: 'aws+dns@example.com', accountId: '444444444444' };
  inventory.manifest.stacks.OrgForgeFoundationStack = { state: 'owned', accountKeys: ['foundation/dns'] };
  await expect(retireAccount(deps, { inventory, accountId: '444444444444', confirmation: '444444444444',
    decommissioned: true, activeAccountIds: [] })).rejects.toThrow(/protected/i);
  expect(deps.describeAccount).not.toHaveBeenCalled();
  expect(deps.closeAccount).not.toHaveBeenCalled();
});

test('organization membership alone cannot authorize closing an unowned account', async () => {
  const { inventory, deps } = fixture();
  await expect(retireAccount(deps, { inventory, accountId: '888888888888', confirmation: '888888888888',
    decommissioned: true, activeAccountIds: [] })).rejects.toThrow(/owned|inventory|project/i);
  expect(deps.closeAccount).not.toHaveBeenCalled();
});

test('missing native authority and malformed IDs fail closed', async () => {
  const { deps } = fixture();
  await expect(retireAccount(deps, { inventory: undefined as never, accountId: '888888888888', confirmation: '888888888888',
    decommissioned: true, activeAccountIds: [] })).rejects.toThrow(/inventory|authority/i);
  await expect(retireAccount(deps, { ...fixture(), accountId: '123', confirmation: '123', decommissioned: true, activeAccountIds: [] }))
    .rejects.toThrow(/account.*id|12/i);
  expect(deps.closeAccount).not.toHaveBeenCalled();
});
