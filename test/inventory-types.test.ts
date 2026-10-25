import { expect, test } from 'vitest';
import { installationIdentity, parseInventoryManifest } from '../lib/inventory/types.js';
import { inventoryFixture } from './fixtures/inventory.js';

test('installation identity binds the management account and organization, not the repo slug', () => {
  expect(installationIdentity({ managementAccountId: '111111111111', organizationId: 'o-example',
    organizationName: 'example-org', homeRegion: 'us-west-2' }).installationId)
    .toBe('org-forge:111111111111:o-example');
});

test('round trips original native identity properties without rewriting email or logical IDs', () => {
  const result = parseInventoryManifest(inventoryFixture());
  expect(result.accounts['project/payments/beta']).toEqual({
    key: 'project/payments/beta', kind: 'project', projectKey: 'payments', envKey: 'beta',
    stackName: 'OrgForgeProjectPaymentsStack', logicalId: 'BetaAccountC789', outputKey: 'BetaAccountId',
    accountName: 'payments-beta', email: 'AWS+payments-beta@Example.com', accountId: '666666666666',
  });
});

test.each([
  ['schema version', (f: any) => { f.version = 2; }],
  ['unknown fields', (f: any) => { f.stateBucket = 'not-supported'; }],
  ['foreign installation id', (f: any) => { f.installation.installationId = 'org-forge:999999999999:o-example'; }],
  ['malformed physical account id', (f: any) => { f.accounts['project/payments/beta'].accountId = '123'; }],
  ['duplicate physical id', (f: any) => { f.accounts['project/payments/beta'].accountId = '222222222222'; }],
  ['management id as a child', (f: any) => { f.accounts['project/payments/beta'].accountId = '111111111111'; }],
  ['missing project classification', (f: any) => { delete f.accounts['project/payments/beta'].projectKey; }],
  ['wrong logical key', (f: any) => { f.accounts['project/payments/beta'].key = 'project/another/beta'; }],
  ['unregistered owner', (f: any) => { f.accounts['project/payments/beta'].stackName = 'UnknownStack'; }],
  ['missing child registration', (f: any) => { f.stacks.OrgForgeProjectPaymentsStack.accountKeys = []; }],
  ['unknown child registration', (f: any) => { f.stacks.OrgForgeProjectPaymentsStack.accountKeys.push('project/missing/beta'); }],
  ['recursive root registration', (f: any) => { f.stacks.OrgForgeBootstrapStack = { state: 'owned', accountKeys: [] }; }],
])('refuses %s rather than accepting corrupt authority', (_, corrupt) => {
  const f = inventoryFixture();
  corrupt(f);
  expect(() => parseInventoryManifest(f)).toThrow();
});

test('refuses two identities bound to the same native resource or output', () => {
  const f = inventoryFixture();
  f.accounts['foundation/source'].logicalId = 'OrgInfraAccountA123';
  expect(() => parseInventoryManifest(f)).toThrow(/binding/i);
  f.accounts['foundation/source'].logicalId = 'SourceAccountB456';
  f.accounts['foundation/source'].outputKey = 'OrgInfraAccountId';
  expect(() => parseInventoryManifest(f)).toThrow(/binding/i);
});

test('pending stack requires its planned template and preserves native intrinsic properties', () => {
  const f: any = inventoryFixture();
  f.stacks.OrgForgeProjectPaymentsStack.state = 'pending';
  delete f.accounts['project/payments/beta'].accountId;
  expect(() => parseInventoryManifest(f)).toThrow(/template/i);
  f.stacks.OrgForgeProjectPaymentsStack.template = {
    Resources: { BetaAccountC789: { Type: 'AWS::Organizations::Account',
      Properties: { AccountName: 'payments-beta', Email: 'AWS+payments-beta@Example.com', ParentIds: [{ Ref: 'ProjectOU' }] },
      DeletionPolicy: 'Retain' } },
    Outputs: { BetaAccountId: { Value: { 'Fn::GetAtt': ['BetaAccountC789', 'AccountId'] } } },
  };
  expect(parseInventoryManifest(f).stacks.OrgForgeProjectPaymentsStack.template?.Resources.BetaAccountC789)
    .toEqual(f.stacks.OrgForgeProjectPaymentsStack.template.Resources.BetaAccountC789);
});

const assignment = { key: 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack', kind: 'management' as const,
  accountId: '111111111111', region: 'us-west-2', stackName: 'OrgForgeAccessAssignmentsStack', purpose: 'assignments' as const, action: 'delete' as const };
test.each([
  ['unpaired management deletion', (f: any) => { delete f.targetStates; }],
  ['deletion with stale creation template', (f: any) => { f.targetStates[assignment.key].template = { Resources: { Assignment: { Type: 'AWS::SSO::Assignment' } } }; }],
  ['deletion with update fingerprint', (f: any) => { f.targetStates[assignment.key].previousFingerprint = 'a'.repeat(64); }],
  ['empty pending creation', (f: any) => { delete f.stacks[assignment.stackName]; f.targets[0].action = 'deploy'; f.targetStates[assignment.key] = { state: 'pending', template: { Resources: {} } }; }],
])('refuses malformed native lifecycle journal: %s', (_, corrupt) => {
  const f: any = inventoryFixture();
  f.targets = [structuredClone(assignment)]; f.targetStates = { [assignment.key]: { state: 'deleting' } };
  f.stacks[assignment.stackName] = { state: 'deleting', accountKeys: [] };
  expect(() => parseInventoryManifest(f)).not.toThrow();
  corrupt(f);
  expect(() => parseInventoryManifest(f)).toThrow();
});
