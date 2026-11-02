import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { deliveryFixture } from './fixtures/delivery.js';
import { buildDeliveryContract, deliveryContractDigest, readDeliveryContract, assertUniqueDeliveryNames } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';

test('contract names are delimited-hash identities and source regions cover home plus all active deployment regions', () => {
  const { contract } = deliveryFixture();
  const token = createHash('sha256').update('["org-forge:111111111111:o-example","payments"]').digest('hex').slice(0, 12);
  expect(contract.pipeline).toEqual({ stackPrefix: `OfP${token}-`, stackName: `OfP${token}-Pipeline`, name: `OfP${token}-Delivery` });
  expect(contract.source.accountId).toBe('333333333333');
  expect(contract.source.regions).toEqual(['eu-west-1', 'us-east-1', 'us-west-2']);
  expect(contract.members.beta.accountId).toBe('666666666666');
  expect(contract.members.prod.authorBridgeRoleArn).toMatch(/^arn:aws:iam::777777777777:role\//);
  expect(contract.members.beta.authorBridgeRoleArn).toBeTruthy();
  expect(contract.members.dev.authorBridgeRoleArn).toBeUndefined();
  expect(contract.bootstrap['eu-west-1'].qualifier).toBe(`p${token.slice(0, 8)}`);
});

test('native accounts win over stale generated hints and reordered configuration has the same digest', () => {
  const f = deliveryFixture();
  const original = deliveryContractDigest(f.contract);
  f.context.generated.accountIds.source = '999999999999';
  f.context.generated.accountIds.projects = {};
  f.config.projects[0].environments.beta!.deployRegions = ['eu-west-1', 'us-west-2'];
  f.context.inventory.accounts = Object.fromEntries(Object.entries(f.context.inventory.accounts).reverse());
  const actual = buildDeliveryContract({ ...f, projectKey: 'payments', state: 'ready' });
  expect(actual.source.accountId).toBe('333333333333');
  expect(deliveryContractDigest(actual)).toBe(original);
});

test('pending/disabled members never acquire authorization and no active account cannot become ready', () => {
  const f = deliveryFixture();
  f.config.projects[0].environments.prod!.enabled = false;
  delete f.context.inventory.accounts['project/payments/beta'].accountId;
  const owner = f.context.inventory.accounts['project/payments/beta'].stackName;
  f.context.inventory.manifest.stacks[owner].template = structuredClone(f.context.inventory.stacks[owner].template);
  f.config.projects[0].environments.sandbox![0].enabled = false;
  const pending = buildDeliveryContract({ ...f, projectKey: 'payments', state: 'pending' });
  expect(pending.members).toEqual({});
  expect(() => buildDeliveryContract({ ...f, projectKey: 'payments', state: 'ready' })).toThrow(/ready|active|pending/i);
});

test('native identity mismatches and account-only projects cannot yield delivery authority', () => {
  const f = deliveryFixture(); f.context.inventory.manifest.installation.installationId = 'org-forge:999999999999:o-example';
  expect(() => buildDeliveryContract({ ...f, projectKey: 'payments', state: 'ready' })).toThrow();
  const g = deliveryFixture(); g.config.projects[0].repository = false;
  expect(() => buildDeliveryContract({ ...g, projectKey: 'payments', state: 'pending' })).toThrow(/repository|delivery/i);
});

test('long/raw project keys cannot alias and all toolkit names remain service-compatible', () => {
  const a = deliveryNames('org-forge:111111111111:o-example', 'a'.repeat(62) + 'b');
  const b = deliveryNames('org-forge:111111111111:o-example', 'a'.repeat(62) + 'c');
  expect(a.stackPrefix).not.toBe(b.stackPrefix);
  const f = deliveryFixture('a'.repeat(40));
  for (const toolkit of Object.values(f.contract.bootstrap)) {
    expect(toolkit.bucketName.length).toBeLessThanOrEqual(63);
    for (const [key, value] of Object.entries(toolkit)) if (key.endsWith('RoleArn')) expect(value.split('/')[1].length).toBeLessThanOrEqual(64);
  }
});

test('installation-wide qualifier/name collisions refuse before a consumer can mutate', () => {
  const a = deliveryFixture().contract; const b = structuredClone(a); b.projectKey = 'another';
  expect(() => assertUniqueDeliveryNames([a, deliveryFixture('other').contract])).not.toThrow();
  expect(() => assertUniqueDeliveryNames([a, b])).toThrow(/collision|duplicate/i);
  expect(() => assertUniqueDeliveryNames([a, a])).toThrow(/collision|duplicate/i);
});

function nativeFixture() {
  const f = deliveryFixture(); const c = f.contract; const names = deliveryNames(c.installationId, c.projectKey);
  const target = { installationId: c.installationId, projectKey: c.projectKey, accountId: '333333333333', region: 'us-west-2', stackName: c.source.foundationStackName };
  const digest = deliveryContractDigest(c);
  const native: OwnedStackSnapshot = { stackName: target.stackName, stackId: `arn:aws:cloudformation:us-west-2:333333333333:stack/${target.stackName}/fixture`,
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': c.installationId, 'org-forge:project': 'payments' },
    outputs: { OrgForgeDeliveryContract: JSON.stringify(c), OrgForgeDeliveryContractDigest: digest }, physicalIds: { Author: names.authorRoleName },
    template: { Resources: { Author: { Type: 'AWS::IAM::Role', Properties: { RoleName: names.authorRoleName, Tags: [{ Key: 'org-forge:contract-revision', Value: digest }] } } } } };
  return { ...f, target, native };
}

test('native output JSON/digest agree with a physical author role revision anchor', async () => {
  const f = nativeFixture();
  expect(await readDeliveryContract({ target: f.target, async readStack() { return f.native; } })).toEqual(f.contract);
});

test.each(['missing', 'digest', 'role-tag', 'role-physical', 'account', 'region', 'project', 'stack', 'status', 'role-arn'])('native contract reader refuses %s drift', async (damage) => {
  const f = nativeFixture();
  if (damage === 'digest') f.native.outputs.OrgForgeDeliveryContractDigest = '0'.repeat(64);
  if (damage === 'role-tag') (f.native.template.Resources.Author.Properties!.Tags as any[])[0].Value = '0'.repeat(64);
  if (damage === 'role-physical') f.native.physicalIds.Author = 'ForeignRole';
  if (damage === 'account') f.native.stackId = f.native.stackId.replace('333333333333', '999999999999');
  if (damage === 'region') f.native.stackId = f.native.stackId.replace('us-west-2', 'us-east-1');
  if (damage === 'project') f.native.tags['org-forge:project'] = 'foreign';
  if (damage === 'stack') f.native.stackName = 'Foreign';
  if (damage === 'status') f.native.status = 'UPDATE_IN_PROGRESS';
  if (damage === 'role-arn') {
    const c = structuredClone(f.contract); c.bootstrap['us-west-2'].deployRoleArn = 'arn:aws:iam::*:role/Admin';
    f.native.outputs.OrgForgeDeliveryContract = JSON.stringify(c); f.native.outputs.OrgForgeDeliveryContractDigest = deliveryContractDigest(c);
  }
  await expect(readDeliveryContract({ target: f.target, async readStack() { return damage === 'missing' ? null : f.native; } })).rejects.toThrow();
});
