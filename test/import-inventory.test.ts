import { expect, test } from 'vitest';
import { parseImportReceipt, renderImportOuTemplate, type ImportReceipt } from '../lib/imports/inventory.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';

export const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const ouId = 'ou-abcd-12345678';
const receipt = { version: 1, kind: 'imported', installationId: binding.installationId, key: 'legacy-payments',
  accountId: '123456789012', ouName: 'Legacy Payments', ouId, phase: 'placed' } satisfies ImportReceipt;

function snapshot() {
  return { stackName: 'OrgForgeImportOu-legacy-payments',
    stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeImportOu-legacy-payments/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    status: 'CREATE_COMPLETE', template: renderImportOuTemplate('r-abcd', receipt),
    outputs: { ImportOuId: ouId }, physicalIds: { ImportedOu: ouId },
    tags: { 'org-forge:import-installation': binding.installationId } } satisfies OwnedStackSnapshot;
}

test('only a native import-tagged OU stack at the exact binding can supply a receipt', () => {
  const stack = snapshot();
  expect(parseImportReceipt(stack, binding)).toEqual(receipt);
  expect(parseImportReceipt(snapshot(), binding, 'r-abcd')).toEqual(receipt);
  expect(() => parseImportReceipt(snapshot(), binding, 'r-else')).toThrow();
  expect(() => parseImportReceipt({ ...stack, stackId: stack.stackId.replace('us-west-2', 'us-east-1') }, binding)).toThrow();
  expect(() => parseImportReceipt({ ...stack, stackId: stack.stackId.replace('111111111111', '333333333333') }, binding)).toThrow();
  expect(() => parseImportReceipt({ ...stack, tags: { 'org-forge:installation': binding.installationId } }, binding)).toThrow();
  expect(() => parseImportReceipt({ ...stack, outputs: { ImportOuId: 'ou-abcd-abcdefgh' } }, binding)).toThrow();
});

test('recording placement changes only the revision tag in the retained native resource', () => {
  const registered = renderImportOuTemplate('r-abcd', { ...receipt, ouId: undefined, phase: 'registered' });
  const placed = renderImportOuTemplate('r-abcd', receipt);
  expect(registered.Resources.ImportedOu).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { Name: 'Legacy Payments', ParentId: 'r-abcd' } });
  expect(registered.Resources.ImportedOu.Properties?.Tags).not.toEqual(placed.Resources.ImportedOu.Properties?.Tags);
  expect(placed.Outputs).toEqual({ ImportOuId: { Value: { Ref: 'ImportedOu' } } });
});
