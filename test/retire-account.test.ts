import { expect, test, vi } from 'vitest';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { retirementFixture } from './fixtures/retirement.js';

function deps(status = 'ACTIVE') {
  const f = retirementFixture();
  if (['CLOSED', 'PENDING_CLOSURE'].includes(status)) {
    f.live().manifest.retirements = { [f.accountId]: f.receipt };
    f.root().template.Metadata!.OrgForgeInventory = structuredClone(f.live().manifest);
  }
  return {
    ...f.journal, inventory: f.live(),
    describeAccount: vi.fn().mockResolvedValue({ status }),
    closeAccount: vi.fn().mockResolvedValue(undefined),
    verifySettledAccess: vi.fn().mockResolvedValue(undefined),
    listAccountIds: vi.fn().mockResolvedValue(['666666666666']),
    getCallerAccountId: vi.fn().mockResolvedValue('111111111111'),
    getOrganizationId: vi.fn().mockResolvedValue('o-example'),
  };
}

const input = { accountId: '666666666666', confirmation: '666666666666', decommissioned: true, accessWritersStopped: true,
  inventory: retirementFixture().live(), activeAccountIds: [] as string[] };

test('confirmation mismatch refuses before any AWS call', async () => {
  const d = deps();
  await expect(retireAccount(d, { ...input, confirmation: 'x' })).rejects.toThrow(/confirm/i);
  expect(d.describeAccount).not.toHaveBeenCalled();
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('foreign account refuses before describe and close', async () => {
  const d = deps();
  d.listAccountIds.mockResolvedValue([]);
  await expect(retireAccount(d, input)).rejects.toThrow(/organization|member/i);
  expect(d.describeAccount).not.toHaveBeenCalled();
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('protected accounts refuse', async () => {
  const d = deps();
  await expect(
    retireAccount(d, { ...input, accountId: '111111111111', confirmation: '111111111111' }),
  ).rejects.toThrow(/protected/i);
  expect(d.describeAccount).not.toHaveBeenCalled();
});

test('already-closed short-circuits', async () => {
  const d = deps('CLOSED');
  await expect(retireAccount(d, { ...input, inventory: d.inventory })).resolves.toBe('already-closed');
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('requests closure without claiming asynchronous closure has completed', async () => {
  const d = deps('ACTIVE');
  await expect(retireAccount(d, input)).resolves.toBe('closure-requested');
  expect(d.closeAccount).toHaveBeenCalledTimes(1);
  expect(d.closeAccount).toHaveBeenCalledWith('666666666666');
  expect(d.verifySettledAccess).toHaveBeenCalledWith('666666666666');
  expect(d.verifySettledAccess.mock.invocationCallOrder[0]).toBeLessThan(d.closeAccount.mock.invocationCallOrder[0]);
});

test.each(['pending assignment create', 'surviving live assignment', 'unreadable Identity Center page'])(
  'refuses to close or record a new retirement when access verification reports %s', async (reason) => {
    const d = deps(); d.verifySettledAccess.mockRejectedValue(new Error(reason));
    await expect(retireAccount(d, input)).rejects.toThrow(reason);
    expect(d.closeAccount).not.toHaveBeenCalled();
    expect((await d.loadInventory()).manifest.retirements).toBeUndefined();
  },
);

test('closure requires an explicit acknowledgement that grant writers are stopped', async () => {
  const d = deps();
  await expect(retireAccount(d, { ...input, accessWritersStopped: false })).rejects.toThrow(/writers.*stop/);
  expect(d.verifySettledAccess).not.toHaveBeenCalled();
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test.each(['SUSPENDED', 'UNKNOWN', 'PENDING_ACTIVATION'])('refuses ambiguous or ineligible account state %s', async (state) => {
  const d = deps(state);
  await expect(retireAccount(d, input)).rejects.toThrow(/state|suspended/i);
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('pending closure is an existing request, not another CloseAccount call', async () => {
  const d = deps('PENDING_CLOSURE');
  await expect(retireAccount(d, { ...input, inventory: d.inventory })).resolves.toBe('already-requested');
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('management caller and organization must match native inventory', async () => {
  const d = deps(); d.getCallerAccountId.mockResolvedValue('999999999999');
  await expect(retireAccount(d, input)).rejects.toThrow(/caller|management/i);
  d.getCallerAccountId.mockResolvedValue('111111111111'); d.getOrganizationId.mockResolvedValue('o-other');
  await expect(retireAccount(d, input)).rejects.toThrow(/organization/i);
  expect(d.closeAccount).not.toHaveBeenCalled();
});

test('active accounts and missing decommission acknowledgement refuse before mutation', async () => {
  const d = deps();
  await expect(retireAccount(d, { ...input, activeAccountIds: ['666666666666'] })).rejects.toThrow(/active/i);
  await expect(retireAccount(d, { ...input, decommissioned: false })).rejects.toThrow(/decommission/i);
  expect(d.closeAccount).not.toHaveBeenCalled();
});
