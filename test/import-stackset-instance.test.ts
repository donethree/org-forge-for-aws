import { expect, test, vi } from 'vitest';
import { ensureImportInstance, type ImportInstanceDeps } from '../lib/imports/stackset-instance.js';
import type { ImportReceipt } from '../lib/imports/inventory.js';

const target = { stackSetId: 'OrgForgeImportedAccountAccess:uuid', accountId: '123456789012', ouId: 'ou-abcd-12345678', region: 'us-west-2' };
const receipt = { key: 'legacy', accountId: target.accountId, ouId: target.ouId, ouName: 'Legacy', phase: 'placed', version: 1,
  kind: 'imported', installationId: 'org-forge:111111111111:o-example123' } satisfies ImportReceipt;
const stackId = 'arn:aws:cloudformation:us-west-2:123456789012:stack/StackSet-OrgForgeImportedAccountAccess-1/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const roleArn = 'arn:aws:iam::123456789012:role/OrgForgeImportedAccountAccessRole';
const roleId = 'AROAABCDEFGHIJKLMNOPQ';
const instance = { StackSetId: target.stackSetId, Account: target.accountId, OrganizationalUnitId: target.ouId,
  Region: target.region, Status: 'CURRENT', StackInstanceStatus: { DetailedStatus: 'SUCCEEDED' }, StackId: stackId, LastOperationId: 'attempt-1' } as const;
const result = { Account: target.accountId, Region: target.region, Status: 'SUCCEEDED', OrganizationalUnitId: target.ouId } as const;

function fixture() {
  let saved: ImportReceipt = receipt;
  let created = false;
  const deps = {
    revalidate: vi.fn(async () => {}),
    persist: async (next: ImportReceipt) => { saved = next; return next; },
    operationId: () => 'attempt-1', sleep: async () => {},
    create: vi.fn(async (input) => {
      expect(saved.attempt).toEqual({ target, operationId: input.OperationId });
      created = true;
      return input.OperationId;
    }),
    operation: async () => created ? { StackSetId: target.stackSetId, OperationId: 'attempt-1', Action: 'CREATE', Status: 'SUCCEEDED' } : undefined,
    results: async () => [result],
    instance: async () => created ? instance : undefined,
    verifyRole: vi.fn(async () => ({ account: target.accountId, callerArn: 'arn:aws:sts::123456789012:assumed-role/OrgForgeImportedAccountAccessRole/pipeline',
      roleArn, roleId, callerId: `${roleId}:pipeline`, ownedRoleId: roleId,
      resources: [{ LogicalResourceId: 'ImportedAccountAccessRole', PhysicalResourceId: 'OrgForgeImportedAccountAccessRole', ResourceType: 'AWS::IAM::Role', ResourceStatus: 'CREATE_COMPLETE' as const, LastUpdatedTimestamp: new Date(0) }] })),
  } satisfies ImportInstanceDeps;
  return { deps, saved: () => saved, setCreated: (value: boolean) => { created = value; } };
}

test('journals intent then deploys, proves and checkpoints an exact single target', async () => {
  const { deps, saved } = fixture();
  await expect(ensureImportInstance(deps, receipt, target)).resolves.toEqual({ target, roleArn, stackId, roleId });
  expect(deps.create).toHaveBeenCalledExactlyOnceWith({ StackSetName: target.stackSetId, OperationId: 'attempt-1', CallAs: 'SELF',
    DeploymentTargets: { OrganizationalUnitIds: [target.ouId], Accounts: [target.accountId], AccountFilterType: 'INTERSECTION' }, Regions: [target.region] });
  expect(deps.verifyRole).toHaveBeenCalledExactlyOnceWith({ roleArn, stackId, target });
  expect(saved()).toMatchObject({ phase: 'role-ready', instance: { target, roleArn, stackId } });
});

test('resumes an ambiguous accepted submission without a second create or new token', async () => {
  const { deps, saved } = fixture();
  const create = deps.create;
  deps.create = vi.fn(async (input) => { await create(input); throw new Error('timeout'); });
  await expect(ensureImportInstance(deps, receipt, target)).rejects.toThrow('timeout');
  expect(saved().attempt?.operationId).toBe('attempt-1');
  await expect(ensureImportInstance(deps, saved(), target)).resolves.toMatchObject({ stackId });
  expect(deps.create).toHaveBeenCalledTimes(1);
});

test.each([
  { results: async () => [{ ...result, Region: 'us-east-1' }] },
  { instance: async () => ({ ...instance, Status: 'OUTDATED' }) },
  { instance: async () => ({ ...instance, StackId: stackId.replace('123456789012', '222222222222') }) },
  { instance: async () => undefined },
] satisfies Partial<ImportInstanceDeps>[])('never assumes a role without complete instance evidence (%#)', async (override) => {
  const { deps, setCreated } = fixture();
  setCreated(true);
  await expect(ensureImportInstance({ ...deps, ...override }, { ...receipt, attempt: { target, operationId: 'attempt-1' } }, target)).rejects.toThrow();
  expect(deps.verifyRole).not.toHaveBeenCalled();
});

test('a successful assumption is not sufficient proof of role ownership', async () => {
  const { deps } = fixture();
  await expect(ensureImportInstance({ ...deps, verifyRole: async () => ({ ...await deps.verifyRole(), resources: [] }) }, receipt, target)).rejects.toThrow(/ownership/);
});

test('a same-name replacement still fails even when IAM and STS agree on its new ID', async () => {
  const { deps, saved } = fixture();
  await expect(ensureImportInstance({ ...deps, verifyRole: async () => ({ ...await deps.verifyRole(),
    roleId: 'AROABBBBBBBBBBBBBBBBB', callerId: 'AROABBBBBBBBBBBBBBBBB:pipeline' }) }, receipt, target)).rejects.toThrow(/ownership/);
  expect(saved().phase).toBe('placed');
});

test('an established import with missing operation evidence cannot recreate its stack', async () => {
  const { deps } = fixture();
  const ready = { ...receipt, phase: 'role-ready' as const, attempt: { target, operationId: 'attempt-1' }, instance: { target, stackId, roleArn, roleId } };
  await expect(ensureImportInstance(deps, ready, target)).rejects.toThrow();
  expect(deps.create).not.toHaveBeenCalled();
});

test('only a confirmed cancelled target with no instance can retry using a fresh token', async () => {
  const { deps, saved } = fixture();
  const previous = { ...receipt, attempt: { target, operationId: 'old-token' } };
  const retry: ImportInstanceDeps = { ...deps, operation: async (attempt) => attempt.operationId === 'old-token' ?
    { StackSetId: target.stackSetId, OperationId: 'old-token', Action: 'CREATE', Status: 'STOPPED' } : deps.operation(),
  results: async (attempt: { operationId: string }) => attempt.operationId === 'old-token' ? [{ ...result, Status: 'CANCELLED' }] : [result] };
  await expect(ensureImportInstance(retry, previous, target)).resolves.toMatchObject({ stackId });
  expect(saved().attempt?.operationId).toBe('attempt-1');
  expect(deps.revalidate).toHaveBeenCalled();
});
