import { expect, test, vi } from 'vitest';
import { reconcileImports, type ImportReconcileDeps } from '../lib/imports/reconcile.js';
import { ensureImportedMemberAccess, type ImportAccessDeps } from '../lib/imports/member-access.js';
import { retireAccount, type RetireDeps } from '../lib/lifecycle/retire-account.js';
import { retirementFixture } from './fixtures/retirement.js';
import type { ImportInstanceProof, ImportReceipt } from '../lib/imports/inventory.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const accountId = '123456789012', key = 'legacy', ouId = 'ou-abcd-12345678', rootId = 'r-abcd';
const stackSetId = 'OrgForgeImportedAccountAccess:one';
const instance: ImportInstanceProof = { target: { stackSetId, accountId, ouId, region: binding.homeRegion },
  stackId: `arn:aws:cloudformation:us-west-2:${accountId}:stack/StackSet-OrgForgeImportedAccountAccess-123/abc`,
  roleArn: `arn:aws:iam::${accountId}:role/OrgForgeImportedAccountAccessRole`, roleId: 'AROAABCDEFGHIJKLMNOPQ' };
const receipt: ImportReceipt = { version: 1, kind: 'imported', key, installationId: binding.installationId, accountId, ouName: 'Legacy', ouId,
  phase: 'role-ready', instance, attempt: { target: instance.target, operationId: 'attempt-1' } };
const baseline = `arn:aws:cloudformation:us-west-2:${accountId}:stack/OrgForgeImportMember-legacy/abc`;
const assignments = 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeImportAccess-legacy/abc';
const flags = { identityEnabled: true, diagnosticsEnabled: true };
const ids = { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', groupIds: { OrgAdmins: 'aaa', OrgForgeDiagnostics: 'bbb' },
  permissionSetArns: { OrganizationAdmin: 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-1111111111111111',
    OrgForgeDiagnostics: 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-2222222222222222' } };

test('empty declarations perform no discovery or reconciliation', async () => {
  expect(await reconcileImports({} as ImportReconcileDeps, { declarations: [], binding, ...flags })).toEqual({ ready: [], failed: [] });
});

test('a pending import never activates setup, and never blocks a valid import', async () => {
  const events: string[] = [];
  const deps: ImportReconcileDeps = {
    qualify: async (declaration) => { events.push(`qualify:${declaration.key}`); if (declaration.key !== key) throw new Error('pending');
      return { binding, declaration, destination: { kind: 'recorded', receipt }, rootId, receipts: [], reservedIds: new Set(), protectedOuIds: new Set() }; },
    setup: async () => { events.push('setup'); return stackSetId; },
    place: async () => { events.push('place'); return receipt; },
    instance: async () => { events.push('instance'); return { proof: instance, receipt }; },
    memberAccess: async () => { events.push('access'); return { ...receipt, phase: 'ready', baselineStackId: baseline }; },
  };
  const pending = { key: 'pending', accountId: '333333333333', ouName: 'Legacy' };
  expect((await reconcileImports(deps, { binding, ...flags, declarations: [pending] })).failed).toHaveLength(1);
  expect(events.splice(0)).toEqual(['qualify:pending']);
  const result = await reconcileImports(deps, { binding, ...flags, declarations: [pending, { key, accountId, ouName: 'Legacy' }] });
  expect(result.ready).toEqual(['legacy']);
  expect(result.failed.map((f) => f.key)).toEqual(['pending']);
  expect(events).toEqual(['qualify:pending', 'qualify:legacy', 'setup', 'place', 'instance', 'access']);
});

test('baseline and existing SSO identities are reconciled before the ready checkpoint', async () => {
  const events: string[] = [];
  const deps: ImportAccessDeps = { revalidate: async () => {},
    baseline: async (name) => { expect(name).toBe('OrgForgeImportMember-legacy'); events.push('baseline'); return baseline; },
    identities: async () => ids,
    assignments: async (name, desired) => { expect(name).toBe('OrgForgeImportAccess-legacy');
      expect(desired).toEqual([{ instanceArn: ids.instanceArn, permissionSetArn: ids.permissionSetArns.OrganizationAdmin, groupId: 'aaa', accountId },
        { instanceArn: ids.instanceArn, permissionSetArn: ids.permissionSetArns.OrgForgeDiagnostics, groupId: 'bbb', accountId }]);
      events.push('assignments'); return assignments; },
    persist: async (next) => { events.push(next.phase); return next; },
  };
  expect(await ensureImportedMemberAccess(deps, { receipt, instance, ...flags })).toMatchObject({ phase: 'ready', baselineStackId: baseline, assignmentStackId: assignments });
  expect(events).toEqual(['baseline', 'baseline-ready', 'assignments', 'ready']);
});

test('identity disablement requests only the previously owned assignment stack be emptied', async () => {
  const existing = { ...receipt, baselineStackId: baseline, assignmentStackId: assignments, phase: 'ready' } as const;
  const patch = vi.fn(async () => assignments);
  const identities = vi.fn(async () => ids);
  await ensureImportedMemberAccess({ revalidate: async () => {}, baseline: async () => baseline, identities,
    assignments: patch, persist: async (next) => next }, { receipt: existing, instance, identityEnabled: false, diagnosticsEnabled: false });
  expect(identities).not.toHaveBeenCalled();
  expect(patch).toHaveBeenCalledExactlyOnceWith('OrgForgeImportAccess-legacy', [], existing);
});

test('an imported ID cannot enter the project retirement flow', async () => {
  const f = retirementFixture();
  await expect(retireAccount({} as RetireDeps, { inventory: f.live(), accountId, confirmation: accountId, decommissioned: true, activeAccountIds: [] }))
    .rejects.toThrow(/not an owned project account/);
});
