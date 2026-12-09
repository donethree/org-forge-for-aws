import { expect, test, vi } from 'vitest';
import type { CreateStackInstancesCommandInput } from '@aws-sdk/client-cloudformation';
import { ensureImportPlacement, qualifyImport, type ImportPlacementDeps } from '../lib/imports/eligibility.js';
import type { ImportReceipt, SharedPlacement } from '../lib/imports/inventory.js';
import { reconcileImports } from '../lib/imports/reconcile.js';
import { ensureImportInstance } from '../lib/imports/stackset-instance.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const rootId = 'r-abcd', ouId = 'ou-abcd-12345678', ouName = 'Legacy workloads';
const declarations = [{ key: 'legacy-payments', accountId: '123456789012', ouName }, { key: 'legacy-reporting', accountId: '234567890123', ouName }];
const stackSetId = 'OrgForgeImportedAccountAccess:one';

function fixture(external: boolean) {
  const records = new Map<string, ImportReceipt>();
  const parents = new Map([[declarations[0].accountId, rootId], [declarations[1].accountId, external ? ouId : rootId], ['999999999999', ouId]]);
  const placement: SharedPlacement = { rootId, ouId, ouName, owner: { kind: 'shared-stack', stackId: 'fixture-native-arn' } };
  let visible = external, created = false;
  const moveAccount = vi.fn(async (id: string, from: string, to: string) => {
    expect(parents.get(id)).toBe(from);
    expect([...records.values()].find((r) => r.accountId === id)).toMatchObject({ phase: 'registered', ouId: to });
    parents.set(id, to);
  });
  const deps = {
    readOrganization: async () => ({ Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' }),
    readAccount: async (id: string) => ({ Id: id, State: 'ACTIVE', JoinedMethod: 'INVITED' }),
    readParent: async (id: string) => parents.get(id)!,
    listChildOus: async () => visible ? [{ Id: ouId, Name: ouName }] : [],
    listOuAccounts: async () => [...parents].filter(([, parent]) => parent === ouId).map(([id]) => id),
    readSharedOu: async () => created ? { state: 'applied' as const, placement } : { state: 'absent' as const },
    createSharedOu: vi.fn(async () => { visible = created = true; return placement; }),
    readReceipt: async (key: string) => records.get(key),
    persistReceipt: vi.fn(async (_root: string, next: ImportReceipt) => { records.set(next.key, next); return next; }), moveAccount,
  } satisfies ImportPlacementDeps;
  const qualify = (declaration: typeof declarations[number]) => qualifyImport(deps, { binding, rootId, declaration,
    receipts: [...records.values()], reservedIds: new Set(), protectedOuIds: new Set() });
  return { deps, qualify, records, parents };
}

test.each([false, true])('reconciles two accounts in one OU with exact member targets (external=%s)', async (external) => {
  const { deps, qualify, records } = fixture(external);
  const operations: CreateStackInstancesCommandInput[] = [];
  const accessed: string[] = [];
  const run = () => reconcileImports({ qualify, setup: async () => stackSetId, place: (e) => ensureImportPlacement(deps, e),
    async instance(_e, receipt, set) {
      const { accountId } = receipt;
      const target = { stackSetId: set, accountId, ouId, region: binding.homeRegion };
      const role = 'OrgForgeImportedAccountAccessRole', roleId = 'AROAABCDEFGHIJKLMNOPQ';
      const roleArn = `arn:aws:iam::${accountId}:role/${role}`;
      const stackId = `arn:aws:cloudformation:us-west-2:${accountId}:stack/StackSet-OrgForgeImportedAccountAccess-example/abc`;
      const operationId = `attempt-${accountId}`;
      const made = () => operations.some((o) => o.OperationId === operationId);
      const proof = await ensureImportInstance({ revalidate: async () => { expect(await deps.readParent(accountId)).toBe(ouId); },
        persist: (next) => deps.persistReceipt(rootId, next), operationId: () => operationId, sleep: async () => {},
        create: async (input) => { operations.push(input); return input.OperationId; },
        operation: async () => made() ? { OperationId: operationId, StackSetId: set, Action: 'CREATE', Status: 'SUCCEEDED' } : undefined,
        results: async () => [{ Account: accountId, Region: binding.homeRegion, OrganizationalUnitId: ouId, Status: 'SUCCEEDED' }],
        instance: async () => made() ? { Account: accountId, Region: binding.homeRegion, OrganizationalUnitId: ouId, StackSetId: set, StackId: stackId,
          Status: 'CURRENT', StackInstanceStatus: { DetailedStatus: 'SUCCEEDED' }, LastOperationId: operationId } : undefined,
        verifyRole: async () => ({ account: accountId, callerArn: `arn:aws:sts::${accountId}:assumed-role/${role}/build`, callerId: `${roleId}:build`,
          roleArn, roleId, ownedRoleId: roleId, resources: [{ LogicalResourceId: 'ImportedAccountAccessRole', PhysicalResourceId: role,
            ResourceType: 'AWS::IAM::Role', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: new Date(0) }] }),
      }, receipt, target);
      return { receipt: records.get(receipt.key)!, proof };
    },
    async memberAccess(_e, { receipt }) {
      if (receipt.phase === 'ready') return receipt;
      accessed.push(receipt.accountId);
      return deps.persistReceipt(rootId, { ...receipt, phase: 'ready', baselineStackId: 'fixture-baseline' });
    },
  }, { binding, declarations, identityEnabled: true, diagnosticsEnabled: true });
  expect(await run()).toEqual({ ready: declarations.map(({ key }) => key), failed: [] });
  expect(deps.createSharedOu).toHaveBeenCalledTimes(external ? 0 : 1);
  expect(deps.moveAccount.mock.calls).toEqual(declarations.slice(0, external ? 1 : 2).map(({ accountId }) => [accountId, rootId, ouId]));
  expect([...records.values()]).toEqual(declarations.map(({ key, accountId }) => expect.objectContaining({ key, accountId, ouId, version: 2, phase: 'ready' })));
  expect(operations.map((o) => ({ targets: o.DeploymentTargets, regions: o.Regions }))).toEqual(declarations.map(({ accountId }) => ({
    targets: { OrganizationalUnitIds: [ouId], Accounts: [accountId], AccountFilterType: 'INTERSECTION' }, regions: ['us-west-2'],
  })));
  expect(accessed).toEqual(declarations.map(({ accountId }) => accountId));
  const counts = [deps.moveAccount.mock.calls.length, deps.persistReceipt.mock.calls.length, operations.length, accessed.length];
  expect((await run()).failed).toEqual([]);
  expect([deps.moveAccount.mock.calls.length, deps.persistReceipt.mock.calls.length, operations.length, accessed.length]).toEqual(counts);
});

test.each(['before-move', 'after-move'])('resumes the pinned initial enrollment after interruption (%s)', async (when) => {
  const { deps, qualify, records } = fixture(true);
  const [declaration] = declarations;
  if (when === 'before-move') deps.moveAccount.mockRejectedValueOnce(new Error('interrupted'));
  else {
    const persist = deps.persistReceipt.getMockImplementation()!;
    deps.persistReceipt.mockImplementationOnce(persist).mockRejectedValueOnce(new Error('interrupted'));
  }
  await expect(ensureImportPlacement(deps, await qualify(declaration))).rejects.toThrow('interrupted');
  expect(records.get(declaration.key)).toMatchObject({ ouId, phase: 'registered' });
  expect(await ensureImportPlacement(deps, await qualify(declaration))).toMatchObject({ ouId, phase: 'placed' });
  expect(deps.moveAccount.mock.calls).toHaveLength(when === 'after-move' ? 1 : 2);
  expect(deps.createSharedOu).not.toHaveBeenCalled();
});
