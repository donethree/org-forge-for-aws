import { expect, test, vi } from 'vitest';
import { retireAccount } from '../lib/lifecycle/retire-account.js';

function deps(status = 'ACTIVE') {
  return {
    describeAccount: vi.fn().mockResolvedValue({ status }),
    closeAccount: vi.fn().mockResolvedValue(undefined),
    listAccountIds: vi.fn().mockResolvedValue(['666666666666']),
  };
}

const input = { accountId: '666666666666', confirmation: '666666666666', protectedAccountIds: ['111111111111'] };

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
    retireAccount(d, { accountId: '111111111111', confirmation: '111111111111', protectedAccountIds: ['111111111111'] }),
  ).rejects.toThrow(/protected/i);
  expect(d.describeAccount).not.toHaveBeenCalled();
});

test('already-closed short-circuits', async () => {
  for (const status of ['CLOSED', 'SUSPENDED']) {
    const d = deps(status);
    await expect(retireAccount(d, input)).resolves.toBe('already-closed');
    expect(d.closeAccount).not.toHaveBeenCalled();
  }
});

test('closes open account', async () => {
  const d = deps('ACTIVE');
  await expect(retireAccount(d, input)).resolves.toBe('closed');
  expect(d.closeAccount).toHaveBeenCalledTimes(1);
  expect(d.closeAccount).toHaveBeenCalledWith('666666666666');
});
