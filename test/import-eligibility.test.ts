import { expect, test } from 'vitest';
import { ensureImportPlacement, qualifyImport, type ImportEligibilityDeps } from '../lib/imports/eligibility.js';
import type { ImportReceipt } from '../lib/imports/inventory.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const declaration = { key: 'legacy-payments', accountId: '123456789012' };
const rootId = 'r-abcd', ouId = 'ou-abcd-12345678';
const account = { Id: declaration.accountId, Name: 'Legacy Payments', State: 'ACTIVE', JoinedMethod: 'INVITED' };
const organization = { Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' };
const receipt = { ...declaration, version: 1, kind: 'imported', installationId: binding.installationId,
  ouName: 'Legacy Payments', phase: 'registered' } satisfies ImportReceipt;
const input = { declaration, binding, rootId, receipts: [], reservedIds: new Set<string>() };
function readers(overrides: Partial<ImportEligibilityDeps> = {}): ImportEligibilityDeps {
  return { readOrganization: async () => organization, readAccount: async () => account, readParent: async () => rootId,
    listChildOus: async () => [], listOuAccounts: async () => [], ...overrides };
}

test('accepts an exact invited active account at root and pins its display name', async () => {
  const eligible = await qualifyImport(readers(), input);
  expect(eligible.receipt).toEqual(receipt);
});

test.each([
  { readOrganization: async () => ({ ...organization, Id: 'o-foreign123' }) },
  { readAccount: async () => undefined },
  { readAccount: async () => ({ ...account, State: 'SUSPENDED' }) },
  { readAccount: async () => ({ ...account, JoinedMethod: 'CREATED' }) },
  { readParent: async () => 'ou-abcd-abcdefgh' },
  { listChildOus: async () => [{ Id: 'ou-abcd-abcdefgh', Name: 'Legacy Payments' }] },
] satisfies Partial<ImportEligibilityDeps>[])('refuses missing, foreign, inactive or conflicting live evidence (%#)', async (overrides) => {
  await expect(qualifyImport(readers(overrides), input)).rejects.toThrow();
});

test('never remaps a historic key or account ID, or enrolls reserved IDs', async () => {
  await expect(qualifyImport(readers(), { ...input, receipts: [{ ...receipt, accountId: '999999999999' }] })).rejects.toThrow();
  await expect(qualifyImport(readers(), { ...input, receipts: [{ ...receipt, key: 'old-key' }] })).rejects.toThrow();
  await expect(qualifyImport(readers(), { ...input, reservedIds: new Set([account.Id]) })).rejects.toThrow();
  await expect(qualifyImport(readers(), { ...input, declaration: { ...declaration, accountId: binding.managementAccountId } })).rejects.toThrow();
});

test('resumes an already-made move without making another one', async () => {
  let saved: ImportReceipt = { ...receipt, ouId };
  let moves = 0;
  const deps = { ...readers({ readParent: async () => ouId, listChildOus: async () => [{ Id: ouId, Name: receipt.ouName }],
    listOuAccounts: async () => [account.Id] }), readReceipt: async () => saved,
    persistReceipt: async (_root: string, next: ImportReceipt) => { saved = next; return saved; }, moveAccount: async () => { moves++; } };
  const eligible = await qualifyImport(deps, { ...input, receipts: [saved] });
  expect(await ensureImportPlacement(deps, eligible)).toMatchObject({ phase: 'placed', ouId });
  expect(moves).toBe(0);
});

test('refuses a previously registered OU that now contains an unrelated account', async () => {
  const deps = readers({ listChildOus: async () => [{ Id: ouId, Name: receipt.ouName }], listOuAccounts: async () => ['999999999999'] });
  await expect(qualifyImport(deps, { ...input, receipts: [{ ...receipt, ouId }] })).rejects.toThrow();
});
