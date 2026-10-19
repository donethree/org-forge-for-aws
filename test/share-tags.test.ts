import { expect, test } from 'vitest';
import { recipientTag, validateTagCapacity } from '../lib/images/share-tags.js';
import { sharingResources, CONSUMER_A, SHARING_OWNER } from './fixtures/sharing.js';

test('all existing user tags count toward the resource tag capacity', () => {
  const resource = sharingResources()[0];
  resource.tags = Object.fromEntries(Array.from({ length: 49 }, (_, n) => [`existing-${n}`, 'value']));
  expect(() => validateTagCapacity(resource, { 'org-forge:sharing-owner': SHARING_OWNER, [recipientTag(CONSUMER_A)]: 'pending-add' })).toThrow(/capacity|50/i);
  delete resource.tags['existing-48'];
  expect(() => validateTagCapacity(resource, { 'org-forge:sharing-owner': SHARING_OWNER, [recipientTag(CONSUMER_A)]: 'pending-add' })).not.toThrow();
});

test('updates consume no additional slot and AWS system tags are excluded from the user-tag count', () => {
  const resource = sharingResources()[0];
  resource.tags = { ...Object.fromEntries(Array.from({ length: 50 }, (_, n) => [`existing-${n}`, 'value'])), 'aws:system': 'value' };
  expect(() => validateTagCapacity(resource, { 'existing-0': 'replacement' })).not.toThrow();
  expect(() => validateTagCapacity(resource, { extra: 'value' })).toThrow();
  expect(() => validateTagCapacity(resource, { 'aws:system': 'replacement' })).toThrow();
});

test('invalid recipient IDs and oversized keys/values are rejected locally', () => {
  expect(() => recipientTag('123')).toThrow();
  expect(() => validateTagCapacity(sharingResources()[0], { ['x'.repeat(128)]: 'value' })).toThrow();
  expect(() => validateTagCapacity(sharingResources()[0], { key: 'x'.repeat(257) })).toThrow();
});
