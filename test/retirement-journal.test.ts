import { expect, test } from 'vitest';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { retirementFixture } from './fixtures/retirement.js';

function fixture() {
  const f = retirementFixture(); const control = { status: 'ACTIVE', closes: 0 };
  const deps = { ...f.journal, async getCallerAccountId() { return '111111111111'; }, async getOrganizationId() { return 'o-example'; },
    async listAccountIds() { return control.status === 'NOT_IN_ORGANIZATION' ? [] : [f.accountId]; },
    async describeAccount() { return { status: control.status }; },
    async closeAccount() { control.closes++; f.events.push('close'); },
  };
  const input = { inventory: f.live(), accountId: f.accountId, confirmation: f.accountId, decommissioned: true,
    accessWritersStopped: true, activeAccountIds: [] as string[] };
  return { ...f, control, deps, input };
}

test('verified deactivation is journaled before closure; accepted closure is recorded without claiming completion', async () => {
  const f = fixture(); await expect(retireAccount(f.deps, f.input)).resolves.toBe('closure-requested');
  expect(f.events).toEqual([`read:${f.target.key}`, 'checkpoint:pending', 'close', 'checkpoint:closure-requested']);
  expect(f.live().manifest).toMatchObject({ retirements: { [f.accountId]: { ...f.receipt, state: 'closure-requested' } } });
});

test('failure to checkpoint intent prevents CloseAccount', async () => {
  const f = fixture(); f.deps.persistInventory = async () => { throw new Error('journal unavailable'); };
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow('journal unavailable');
  expect(f.control.closes).toBe(0);
});

test.each(['not-deactivated', 'unfinished', 'active-trust', 'foreign', 'missing'])('refuses closure with %s platform target', async (damage) => {
  const f = fixture();
  if (damage === 'not-deactivated') f.live().manifest.targets![0].action = 'deploy';
  if (damage === 'unfinished') f.live().manifest.targetStates![f.target.key].template = f.native.template;
  if (damage === 'active-trust') (f.native.template.Resources.Role.Properties!.AssumeRolePolicyDocument as any).Statement[0].Effect = 'Allow';
  if (damage === 'foreign') f.native.tags['org-forge:installation'] = 'foreign';
  if (damage === 'missing') f.deps.readTarget = async () => null;
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow(/deactivat|ownership|missing|unfinished|retirement/i);
  expect(f.control.closes).toBe(0);
});

test('remaining management-owned Identity Center assignment prevents closure', async () => {
  const f = fixture(); f.root().template.Resources.Assignment = { Type: 'AWS::SSO::Assignment', Properties: { TargetId: f.accountId } };
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow(/assignment/i);
  expect(f.control.closes).toBe(0);
});

test.each(['CLOSED', 'PENDING_CLOSURE', 'NOT_IN_ORGANIZATION'])('closure accepted before result-checkpoint crash recovers at %s without member access', async (status) => {
  const f = fixture(); const persist = f.deps.persistInventory; let writes = 0;
  f.deps.persistInventory = async (...args) => { if (++writes === 2) throw new Error('crash after accepted close'); await persist(...args); };
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow('crash after accepted close');
  expect(f.control.closes).toBe(1);
  expect(f.live().manifest.retirements![f.accountId].state).toBe('pending');
  f.control.status = status; f.deps.readTarget = async () => { throw new Error('closed member is inaccessible'); };
  await expect(retireAccount(f.deps, { ...f.input, inventory: f.live() })).resolves.toBe(status === 'PENDING_CLOSURE' ? 'already-requested' : 'already-closed');
  expect(f.control.closes).toBe(1);
  expect(f.live().manifest.retirements![f.accountId].state).toBe(status === 'PENDING_CLOSURE' ? 'closure-requested' : 'closed');
});

test('an accepted receipt is idempotent even while Organizations temporarily still reports ACTIVE', async () => {
  const f = fixture(); await retireAccount(f.deps, f.input);
  f.deps.readTarget = async () => { throw new Error('must not read archived member'); };
  await expect(retireAccount(f.deps, { ...f.input, inventory: f.live() })).resolves.toBe('already-requested');
  expect(f.control.closes).toBe(1);
});

test('an unrecorded CLOSED account is not silently adopted as a verified retirement', async () => {
  const f = fixture(); f.control.status = 'CLOSED';
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow(/prior.*intent|unrecorded|recovery/i);
  expect(f.control.closes).toBe(0);
});

test('unresolved management assignment targets cannot be treated as proven cleanup', async () => {
  const f = fixture(); f.root().template.Resources.Assignment = { Type: 'AWS::SSO::Assignment', Properties: { TargetId: { Ref: 'UnknownAccount' } } };
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow(/assignment/i);
  expect(f.control.closes).toBe(0);
});

test('retirement refuses stale root ownership discovered while checking deactivation', async () => {
  const f = fixture(); const read = f.deps.readTarget;
  f.deps.readTarget = async (target) => { const native = await read(target); f.root().template.Description = 'another writer changed root'; return native; };
  await expect(retireAccount(f.deps, f.input)).rejects.toThrow(/concurrent|changed/i);
  expect(f.control.closes).toBe(0);
});

test('a never-initialized account can retire without inventing platform targets', async () => {
  const f = fixture(); f.live().manifest.targets = []; f.live().manifest.targetStates = {};
  f.root().template.Metadata!.OrgForgeInventory = structuredClone(f.live().manifest);
  f.deps.readTarget = async () => { throw new Error('no target should be read'); };
  await retireAccount(f.deps, f.input);
  expect(f.live().manifest.retirements![f.accountId].targets).toEqual({});
  expect(f.control.closes).toBe(1);
});
