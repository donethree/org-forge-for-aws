import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { deliveryFixture } from './fixtures/delivery.js';
import { buildDeliveryContract, deliveryContractDigest, assertUniqueDeliveryNames } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';

test('contract names are delimited-hash identities and source regions cover home plus all active deployment regions', () => {
  const { contract } = deliveryFixture();
  const token = createHash('sha256').update('["org-forge:111111111111:o-example","payments"]').digest('hex').slice(0, 12);
  expect(contract.source.foundationStackName).toBe(`OfP${token}-Foundation`);
  expect(contract.source.accountId).toBe('333333333333');
  expect(contract.source.regions).toEqual(['eu-west-1', 'us-east-1', 'us-west-2']);
  expect(contract.members.beta.accountId).toBe('666666666666');
  expect(contract.members.prod.authorBridgeRoleArn).toMatch(/^arn:aws:iam::777777777777:role\//);
  expect(contract.members.beta.authorBridgeRoleArn).toBeTruthy();
  expect(contract.members.dev.authorBridgeRoleArn).toBeUndefined();
  expect(contract.state).toBe('active');
});

test('native accounts win over stale generated hints and reordered configuration has the same digest', () => {
  const f = deliveryFixture();
  const original = deliveryContractDigest(f.contract);
  f.context.generated.accountIds.source = '999999999999';
  f.context.generated.accountIds.projects = {};
  f.config.projects[0].environments.beta!.deployRegions = ['eu-west-1', 'us-west-2'];
  f.context.inventory.accounts = Object.fromEntries(Object.entries(f.context.inventory.accounts).reverse());
  const actual = buildDeliveryContract({ ...f, projectKey: 'payments', state: 'active' });
  expect(actual.source.accountId).toBe('333333333333');
  expect(deliveryContractDigest(actual)).toBe(original);
});

test('disabled or undiscovered environments simply do not become members', () => {
  const f = deliveryFixture();
  f.config.projects[0].environments.prod!.enabled = false;
  delete f.context.inventory.accounts['project/payments/beta'].accountId;
  const owner = f.context.inventory.accounts['project/payments/beta'].stackName;
  f.context.inventory.manifest.stacks[owner].template = structuredClone(f.context.inventory.stacks[owner].template);
  f.config.projects[0].environments.sandbox![0].enabled = false;
  const partial = buildDeliveryContract({ ...f, projectKey: 'payments', state: 'active' });
  expect(Object.keys(partial.members)).toEqual([]);
});

test('native identity mismatches and account-only projects cannot yield delivery authority', () => {
  const f = deliveryFixture(); f.context.inventory.manifest.installation.installationId = 'org-forge:999999999999:o-example';
  expect(() => buildDeliveryContract({ ...f, projectKey: 'payments', state: 'active' })).toThrow();
  const g = deliveryFixture(); g.config.projects[0].repository = false;
  expect(() => buildDeliveryContract({ ...g, projectKey: 'payments', state: 'active' })).toThrow(/repository|delivery/i);
});

test('long/raw project keys cannot alias protected identities', () => {
  const a = deliveryNames('org-forge:111111111111:o-example', 'a'.repeat(62) + 'b');
  const b = deliveryNames('org-forge:111111111111:o-example', 'a'.repeat(62) + 'c');
  expect(a.stackPrefix).not.toBe(b.stackPrefix);
  expect(a.authorRoleName.length).toBeLessThanOrEqual(64);
  expect(a.foundationStackName.length).toBeLessThanOrEqual(128);
});

test('installation-wide name collisions refuse before a consumer can mutate', () => {
  const a = deliveryFixture().contract; const b = structuredClone(a); b.projectKey = 'another';
  expect(() => assertUniqueDeliveryNames([a, deliveryFixture('other').contract])).not.toThrow();
  expect(() => assertUniqueDeliveryNames([a, b])).toThrow(/collision|duplicate/i);
  expect(() => assertUniqueDeliveryNames([a, a])).toThrow(/collision|duplicate/i);
});
