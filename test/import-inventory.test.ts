import { expect, test } from 'vitest';
import { assertReceiptTransition, importSharedOuStackName, parseImportReceipt, parseSharedImportOu, parseSharedImportReceipt, renderImportOuTemplate,
  renderSharedImportOu, renderSharedImportReceipt, type ImportReceipt, type SharedImportReceipt } from '../lib/imports/inventory.js';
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

const shared = { ...receipt, version: 2, rootId: 'r-abcd', ouName: 'Legacy workloads', owner: { kind: 'external' } } satisfies SharedImportReceipt;
const checkpointName = 'OrgForgeImportAccess-Receipt-legacy-payments';
const arn = (name: string) => `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee`;
function checkpoint(record: SharedImportReceipt = shared) {
  const template = renderSharedImportReceipt(record);
  return { ...snapshot(), stackName: checkpointName, stackId: arn(checkpointName), template, outputs: { ImportOuId: ouId },
    physicalIds: { [Object.keys(template.Resources)[0]]: 'opaque-native-marker' },
    tags: { ...snapshot().tags, 'org-forge:import-key': shared.key, 'org-forge:import-account': shared.accountId } };
}

test('shared account checkpoints prove applied state without creating or referring to an OU resource', () => {
  const stack = checkpoint();
  expect(parseSharedImportReceipt(stack, binding, 'r-abcd')).toEqual(shared);
  expect(Object.values(stack.template.Resources)).toEqual([{ Type: 'AWS::CloudFormation::WaitConditionHandle' }]);
  expect(Object.keys(renderSharedImportReceipt({ ...shared, phase: 'registered' }).Resources)).not.toEqual(Object.keys(stack.template.Resources));
  expect(stack.template.Outputs).toEqual({ ImportOuId: { Value: ouId } });
});

test('rejects incomplete or foreign shared native checkpoints', () => {
  const stack = checkpoint();
  for (const invalid of [{ ...stack, physicalIds: {} }, { ...stack, tags: { ...stack.tags, 'org-forge:import-account': '999999999999' } },
    { ...stack, stackId: stack.stackId.replace('us-west-2', 'us-east-1') }, { ...stack, outputs: { ImportOuId: 'ou-abcd-abcdefgh' } }]) {
    expect(() => parseSharedImportReceipt(invalid, binding, 'r-abcd')).toThrow();
  }
  expect(() => parseSharedImportReceipt(stack, binding, 'r-else')).toThrow();
  expect(() => parseSharedImportReceipt(checkpoint({ ...shared, attempt: { operationId: 'first', target: {
    stackSetId: 'OrgForgeImportedAccountAccess:one', accountId: shared.accountId, ouId: 'ou-abcd-abcdefgh', region: 'us-west-2',
  } } }), binding, 'r-abcd')).toThrow();
});

test('receipt transitions cannot rebind installation, account or shared OU provenance', () => {
  expect(() => assertReceiptTransition(shared, { ...shared, ouId: 'ou-abcd-abcdefgh' })).toThrow();
  expect(() => assertReceiptTransition(shared, { ...shared, rootId: 'r-else' })).toThrow();
  expect(() => assertReceiptTransition(shared, { ...shared, owner: { kind: 'shared-stack', stackId: arn('OrgForgeImportAccess-SharedOu-other') } })).toThrow();
  expect(() => assertReceiptTransition(receipt, shared)).toThrow();
});

test('a retained shared OU is proven by an independent native stack and exact output', () => {
  const name = importSharedOuStackName(binding.installationId, 'r-abcd', shared.ouName);
  const stack = { ...snapshot(), stackName: name, stackId: arn(name), template: renderSharedImportOu(binding, 'r-abcd', shared.ouName) };
  expect(name).toMatch(/^OrgForgeImportAccess-SharedOu-[0-9a-f]{64}$/);
  expect(stack.template.Resources.ImportedOu).toMatchObject({ DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { Name: shared.ouName, ParentId: 'r-abcd' } });
  expect(parseSharedImportOu(stack, binding, 'r-abcd', shared.ouName)).toEqual({ ouId, ouName: shared.ouName, rootId: 'r-abcd',
    owner: { kind: 'shared-stack', stackId: arn(name) } });
  for (const invalid of [{ ...stack, physicalIds: { ImportedOu: 'ou-abcd-abcdefgh' } }, { ...stack, tags: {} }, { ...stack, stackName: checkpointName }]) {
    expect(() => parseSharedImportOu(invalid, binding, 'r-abcd', shared.ouName)).toThrow();
  }
  expect(() => parseSharedImportOu(stack, binding, 'r-else', shared.ouName)).toThrow();
});
