import { expect, test, vi } from 'vitest';
import { ensureDelegatedAdmin } from '../lib/bootstrap/delegated-admin.js';

interface OrgFakes {
  listDelegatedAdministrators: ReturnType<typeof vi.fn>;
  enableAWSServiceAccess: ReturnType<typeof vi.fn>;
  registerDelegatedAdministrator: ReturnType<typeof vi.fn>;
}

function orgs(delegated: string[]): OrgFakes & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    listDelegatedAdministrators: vi.fn().mockImplementation(async () => {
      calls.push('ListDelegatedAdministrators');
      return delegated;
    }),
    enableAWSServiceAccess: vi.fn().mockImplementation(async () => {
      calls.push('EnableAWSServiceAccess');
    }),
    registerDelegatedAdministrator: vi.fn().mockImplementation(async (accountId: string) => {
      calls.push(`RegisterDelegatedAdministrator:${accountId}`);
    }),
  };
}

test('empty list enables service access then registers org-infra', async () => {
  const o = orgs([]);
  const verdict = await ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' });
  expect(verdict).toBe('registered');
  expect(o.calls).toEqual(['ListDelegatedAdministrators', 'EnableAWSServiceAccess', 'RegisterDelegatedAdministrator:222222222222']);
});

test('already registered is a no-op', async () => {
  const o = orgs(['222222222222']);
  const verdict = await ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' });
  expect(verdict).toBe('already-registered');
  expect(o.calls).toEqual(['ListDelegatedAdministrators']);
  expect(o.registerDelegatedAdministrator).not.toHaveBeenCalled();
});

test('foreign delegation is refused instead of silently redirected', async () => {
  const o = orgs(['999999999999']);
  await expect(ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' })).rejects.toThrow(/999999999999/);
  expect(o.enableAWSServiceAccess).not.toHaveBeenCalled();
  expect(o.registerDelegatedAdministrator).not.toHaveBeenCalled();
});

test('operation names surface on failure', async () => {
  const o = orgs([]);
  o.enableAWSServiceAccess.mockRejectedValue(new Error('iss not allowed'));
  await expect(ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' })).rejects.toThrow(/EnableAWSServiceAccess/);
});

test('a registration race succeeds only after a service-scoped reread confirms the native org-infra account', async () => {
  const o = orgs([]);
  o.listDelegatedAdministrators.mockResolvedValueOnce([]).mockResolvedValueOnce(['222222222222']);
  o.registerDelegatedAdministrator.mockRejectedValue(Object.assign(new Error('already registered'), { name: 'AccountAlreadyRegisteredException' }));
  await expect(ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' })).resolves.toBe('already-registered');
  expect(o.listDelegatedAdministrators).toHaveBeenCalledTimes(2);
});

test.each(['foreign-race', 'AccessDenied'])('does not hide a conflicting or unauthorized registration: %s', async (condition) => {
  const o = orgs([]);
  o.listDelegatedAdministrators.mockResolvedValueOnce([]).mockResolvedValueOnce(['999999999999']);
  o.registerDelegatedAdministrator.mockRejectedValue(Object.assign(new Error(condition), {
    name: condition === 'AccessDenied' ? 'AccessDeniedException' : 'AccountAlreadyRegisteredException',
  }));
  await expect(ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' })).rejects.toThrow(/RegisterDelegatedAdministrator|999999999999/);
  expect(o.listDelegatedAdministrators).toHaveBeenCalledTimes(condition === 'AccessDenied' ? 1 : 2);
});

test('an expected delegate mixed with foreign SSO delegation is refused', async () => {
  const o = orgs(['222222222222', '999999999999']);
  await expect(ensureDelegatedAdmin(o, { orgInfraAccountId: '222222222222' })).rejects.toThrow(/999999999999/);
});
