import { expect, test } from 'vitest';
import { planShares } from '../lib/images/share-plan.js';
import { CONSUMER_A as A, CONSUMER_B as B, IMAGES_ACCOUNT, SHARING_OWNER, sharingResources } from './fixtures/sharing.js';

test('unions consumers per shared snapshot rather than reconciling each AMI independently', () => {
  const resources = sharingResources();
  const plan = planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources,
    shares: [{ name: 'a', amiIds: ['ami-a'], accountIds: [A] }, { name: 'b', amiIds: ['ami-b'], accountIds: [B] }] });
  expect(plan.intents.filter((i) => i.resource.kind === 'snapshot').map((i) => [i.resource.id, i.accountId, i.action]))
    .toEqual([['snap-a', A, 'add'], ['snap-a', B, 'add']]);
  expect(resources.every((r) => Object.keys(r.tags).length === 0 && r.grants.length === 0)).toBe(true);
});

test('does not claim pre-existing unmarked grants, even when desired by configuration', () => {
  const resources = sharingResources();
  for (const resource of resources) resource.grants = [A];
  expect(planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources,
    shares: [{ name: 'a', amiIds: ['ami-a'], accountIds: [A] }] }).intents).toEqual([]);
});

test('empty configuration removes only recorded managed tuples, including snapshot-only residue', () => {
  const resources = sharingResources();
  resources[2].tags = { 'org-forge:sharing-owner': SHARING_OWNER, [`org-forge:share:${A}`]: 'active' };
  resources[2].grants = [A, B];
  const result = planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources, shares: [] });
  expect(result.intents).toEqual([{ resource: { kind: 'snapshot', id: 'snap-a' }, accountId: A, action: 'remove' }]);
});

test('removing one AMI does not revoke a snapshot consumer still required by another', () => {
  const resources = sharingResources();
  resources[2].tags = { 'org-forge:sharing-owner': SHARING_OWNER, [`org-forge:share:${A}`]: 'active', [`org-forge:share:${B}`]: 'active' };
  resources[2].grants = [A, B];
  const plan = planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources,
    shares: [{ name: 'b', amiIds: ['ami-b'], accountIds: [B] }] });
  expect(plan.intents.filter((i) => i.resource.kind === 'snapshot')).toEqual([
    { resource: { kind: 'snapshot', id: 'snap-a' }, accountId: A, action: 'remove' },
    { resource: { kind: 'snapshot', id: 'snap-a' }, accountId: B, action: 'add' },
  ]);
});

test.each(['foreign', 'encrypted-image', 'encrypted-snapshot', 'missing-image', 'missing-snapshot', 'malformed-recipient', 'unknown-journal'])
  ('refuses invalid batch before returning mutations: %s', (condition) => {
    const resources = sharingResources();
    const shares = [{ name: 'a', amiIds: ['ami-a'], accountIds: [A] }];
    if (condition === 'foreign') resources[0].tags['org-forge:sharing-owner'] = 'ffffffffffffffff';
    if (condition === 'encrypted-image') resources[0].encrypted = true;
    if (condition === 'encrypted-snapshot') resources[2].encrypted = true;
    if (condition === 'missing-image') resources.splice(0, 1);
    if (condition === 'missing-snapshot') resources.splice(2, 1);
    if (condition === 'malformed-recipient') shares[0].accountIds = ['123'];
    if (condition === 'unknown-journal') resources[0].tags = { 'org-forge:sharing-owner': SHARING_OWNER, [`org-forge:share:${A}`]: 'unrecognized' };
    expect(() => planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources, shares })).toThrow();
  });

test('retains pending intents for cleanup even when their grant was never added', () => {
  const resources = sharingResources();
  resources[0].tags = { 'org-forge:sharing-owner': SHARING_OWNER, [`org-forge:share:${A}`]: 'pending-add' };
  expect(planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources, shares: [] }).intents)
    .toEqual([{ resource: { kind: 'image', id: 'ami-a' }, accountId: A, action: 'remove' }]);
});
