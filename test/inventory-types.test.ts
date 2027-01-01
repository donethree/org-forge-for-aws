import { expect, test } from 'vitest';
import { installationIdentity, parseInventoryManifest } from '../lib/inventory/types.js';
import { inventoryFixture } from './fixtures/inventory.js';

test('installation identity binds the management account and organization, not the repo slug', () => {
  expect(installationIdentity({ managementAccountId: '111111111111', organizationId: 'o-example',
    organizationName: 'example-org', homeRegion: 'us-west-2' }).installationId)
    .toBe('org-forge:111111111111:o-example');
});

test('the removed foundation/source identity is not native inventory authority', () => {
  const f = inventoryFixture();
  (f.accounts as Record<string, unknown>)['foundation/source'] = {
    key: 'foundation/source', kind: 'foundation', stackName: 'OrgForgeBootstrapStack',
    logicalId: 'SourceAccountB456', outputKey: 'SourceAccountId',
    accountName: 'source', email: 'aws+source@example.com', accountId: '333333333333',
  };
  expect(() => parseInventoryManifest(f)).toThrow();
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
  const beta = f.accounts['project/payments/beta'];
  const prod = { ...beta, key: 'project/payments/prod', envKey: 'prod', accountId: '777777777777', email: 'other@example.com', outputKey: 'ProdAccountId' };
  Object.assign(f.accounts, { [prod.key]: prod });
  f.stacks.OrgForgeProjectPaymentsStack.accountKeys.push(prod.key);
  expect(() => parseInventoryManifest(f)).toThrow(/binding/i);
  prod.logicalId = 'ProdAccountB456';
  prod.outputKey = beta.outputKey;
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

const trailReceipt = {
  state: 'pending', accountId: '111111111111', region: 'us-west-2',
  stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeCloudTrailStack/one',
  createChangeSetId: 'arn:aws:cloudformation:us-west-2:111111111111:changeSet/org-forge-create/two',
  revision: 'a'.repeat(40), templateFingerprint: 'b'.repeat(64), lastApplyStartedAt: '2026-12-18T12:00:00.000Z',
};
const archiveReceipt = { ...trailReceipt, state: 'owned', accountId: '222222222222',
  stackId: 'arn:aws:cloudformation:us-west-2:222222222222:stack/OrgForgeCloudTrailArchiveStack/three',
  createChangeSetId: 'arn:aws:cloudformation:us-west-2:222222222222:changeSet/org-forge-create/four',
  physicalId: 'org-forge-cloudtrail-222222222222-us-west-2' };

test('legacy manifests have no CloudTrail receipt or migration marker', () => {
  expect(parseInventoryManifest(inventoryFixture())).not.toHaveProperty('cloudTrail');
});

test('round trips CloudTrail receipts separately from generic stack registration', () => {
  const cloudTrail = { archive: archiveReceipt, trail: trailReceipt };
  const result = parseInventoryManifest({ ...inventoryFixture(), cloudTrail });
  expect(result.cloudTrail).toEqual(cloudTrail);
  expect(result.stacks).toEqual(inventoryFixture().stacks);
});

test.each([
  { trail: { ...trailReceipt, state: 'owned' } },
  { trail: { ...trailReceipt, physicalId: 'OrgForgeOrganizationTrail' } },
  { trail: { ...trailReceipt, stackId: `${trailReceipt.stackId}/extra` } },
  { trail: { ...trailReceipt, createChangeSetId: archiveReceipt.createChangeSetId } },
  { trail: { ...trailReceipt, revision: '' } },
  { trail: { ...trailReceipt, templateFingerprint: 'other' } },
  { trail: { ...trailReceipt, lastApplyStartedAt: 'yesterday' } },
  { archive: { ...archiveReceipt, accountId: '333333333333',
    stackId: archiveReceipt.stackId.replace('222222222222', '333333333333'),
    createChangeSetId: archiveReceipt.createChangeSetId.replace('222222222222', '333333333333') } },
])('rejects a malformed or foreign CloudTrail receipt %#', (cloudTrail) => {
  expect(() => parseInventoryManifest({ ...inventoryFixture(), cloudTrail })).toThrow();
});

test('the dedicated management trail cannot be registered as a generic stack', () => {
  const f = inventoryFixture();
  expect(() => parseInventoryManifest({ ...f, stacks: { ...f.stacks,
    OrgForgeCloudTrailStack: { state: 'owned', accountKeys: [] } } })).toThrow(/dedicated|CloudTrail/i);
});
