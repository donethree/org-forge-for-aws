import { expect, test } from 'vitest';
import { ensureImportPlacement, qualifyImport, type ImportEligibilityDeps } from '../lib/imports/eligibility.js';
import type { ImportReceipt, SharedImportReceipt, SharedPlacement } from '../lib/imports/inventory.js';
import { listImportRootOus, resolveRootOu } from '../lib/imports/shared-placement.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const declaration = { key: 'legacy-payments', accountId: '123456789012', ouName: 'Legacy Payments' };
const rootId = 'r-abcd', ouId = 'ou-abcd-12345678';
const account = { Id: declaration.accountId, Name: 'Legacy Payments', State: 'ACTIVE', JoinedMethod: 'INVITED' };
const organization = { Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' };
const receipt = { ...declaration, version: 1, kind: 'imported', installationId: binding.installationId,
  ouName: 'Legacy Payments', phase: 'registered' } satisfies ImportReceipt;
const input = { declaration, binding, rootId, receipts: [], reservedIds: new Set<string>(), protectedOuIds: new Set<string>() };
function readers(overrides: Partial<ImportEligibilityDeps> = {}): ImportEligibilityDeps {
  return { readOrganization: async () => organization, readAccount: async () => account, readParent: async () => rootId,
    listChildOus: async () => [], listOuAccounts: async () => [], readSharedOu: async () => ({ state: 'absent' }), ...overrides };
}

test('a new root account selects the configured name, not its display name', async () => {
  const eligible = await qualifyImport(readers(), { ...input, declaration: { ...declaration, ouName: 'Legacy workloads' } });
  expect(eligible.destination).toEqual({ kind: 'create', ouName: 'Legacy workloads' });
});

test.each([
  { readOrganization: async () => ({ ...organization, Id: 'o-foreign123' }) },
  { readAccount: async () => undefined },
  { readAccount: async () => ({ ...account, State: 'SUSPENDED' }) },
  { readAccount: async () => ({ ...account, JoinedMethod: 'CREATED' }) },
  { readParent: async () => 'ou-abcd-abcdefgh' },
  { listChildOus: async () => [{ Id: 'ou-abcd-abcdefgh', Name: 'Legacy Payments' }, { Id: ouId, Name: 'Legacy Payments' }] },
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
    persistReceipt: async (_root: string, next: ImportReceipt) => { saved = next; return saved; }, moveAccount: async () => { moves++; },
    createSharedOu: async (): Promise<SharedPlacement> => { throw new Error('legacy receipt must not create a shared OU'); } };
  const eligible = await qualifyImport(deps, { ...input, receipts: [saved] });
  expect(await ensureImportPlacement(deps, eligible)).toMatchObject({ phase: 'placed', ouId });
  expect(moves).toBe(0);
});

const live = [{ Id: ouId, Name: declaration.ouName }];
const placement = { ouId, ouName: declaration.ouName, rootId, owner: { kind: 'external' } } as const;
test('reuses a separately created OU for a member already there', async () => {
  const result = await qualifyImport(readers({ readParent: async () => ouId, listChildOus: async () => live }), input);
  expect(result.destination).toEqual({ kind: 'reuse', placement });
});

test('rejects reserved OU names and protected native IDs even when renamed', async () => {
  for (const name of ['Infrastructure', 'Applications']) {
    await expect(qualifyImport(readers(), { ...input, declaration: { ...declaration, ouName: name } })).rejects.toThrow(/protected/i);
  }
  await expect(qualifyImport(readers({ listChildOus: async () => live }), { ...input, protectedOuIds: new Set([ouId]) })).rejects.toThrow(/protected/i);
  await expect(qualifyImport(readers({ listChildOus: async () => live }), { ...input,
    receipts: [{ ...receipt, key: 'another', accountId: '999999999999', ouId }] })).rejects.toThrow(/protected/i);
});

test('a removed sibling receipt blocks changing the recorded shared OU under the same name', async () => {
  const prior = { ...receipt, ...placement, version: 2, accountId: '999999999999', key: 'another' } satisfies SharedImportReceipt;
  const deps = readers({ listChildOus: async () => [{ ...live[0], Id: 'ou-abcd-abcdefgh' }] });
  await expect(qualifyImport(deps, { ...input, receipts: [prior] })).rejects.toThrow(/shared.*OU/i);
});

test('a pinned import may not move to a different OU or be moved again from the root', async () => {
  const placed = { ...receipt, ...placement, version: 2, phase: 'placed' } satisfies SharedImportReceipt;
  await expect(qualifyImport(readers({ listChildOus: async () => live }), { ...input, receipts: [placed] })).rejects.toThrow(/parent/i);
  await expect(qualifyImport(readers(), { ...input, declaration: { ...declaration, ouName: 'new-name' }, receipts: [placed] })).rejects.toThrow(/remap/i);
});

test('a pending native OU creation cannot adopt a conflicting live match', async () => {
  await expect(qualifyImport(readers({ listChildOus: async () => live, readSharedOu: async () => ({ state: 'pending' }) }), input)).rejects.toThrow(/pending/i);
});

test('OU discovery traverses empty pages and rejects repeated or incomplete evidence', async () => {
  expect(await listImportRootOus(async (token) => token ? { OrganizationalUnits: live } : { OrganizationalUnits: [], NextToken: 'more' })).toEqual(live);
  await expect(listImportRootOus(async () => ({ OrganizationalUnits: [], NextToken: 'cycle' }))).rejects.toThrow(/pagination/i);
  expect(() => resolveRootOu(rootId, declaration.ouName, [{ Name: declaration.ouName }])).toThrow(/evidence/i);
});

test('refuses a previously registered OU that now contains an unrelated account', async () => {
  const deps = readers({ listChildOus: async () => [{ Id: ouId, Name: receipt.ouName }], listOuAccounts: async () => ['999999999999'] });
  await expect(qualifyImport(deps, { ...input, receipts: [{ ...receipt, ouId }] })).rejects.toThrow();
});
