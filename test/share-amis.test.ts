import { expect, test } from 'vitest';
import { syncAmiShares, type ShareAmisDeps } from '../lib/images/share-amis.js';
import { sharingMemory } from './fixtures/sharing-memory.js';
import { sharingResources, SHARING_OWNER, IMAGES_ACCOUNT, CONSUMER_A as A, CONSUMER_B as B } from './fixtures/sharing.js';

function setup() {
  const memory = sharingMemory(sharingResources());
  const deps: ShareAmisDeps = {
    async describeRequested(ids) {
      return memory.resources().filter((r) => r.kind === 'snapshot' || ids.includes(r.id));
    },
    async discoverManaged() { return memory.resources().filter((r) => r.tags['org-forge:sharing-owner'] === SHARING_OWNER); },
    writer: memory.writer,
  };
  return { memory, deps };
}
const input = { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT,
  shares: [{ name: 'gpu', amiIds: ['ami-a'], accountIds: [A] }] };

test('public sync journals additions and preserves unmarked launch and snapshot permissions', async () => {
  const s = setup();
  expect(await syncAmiShares(s.deps, input)).toEqual({ gpu: 'synced' });
  expect(s.memory.resources().find((r) => r.id === 'ami-a')?.grants).toEqual([A]);
  expect(s.memory.resources().find((r) => r.id === 'snap-a')?.grants).toEqual([A]);
  await syncAmiShares(s.deps, { ...input, shares: [] });
  expect(s.memory.resources().flatMap((r) => r.grants)).toEqual([]);
});

test('same AMI in multiple shares converges to the recipient union', async () => {
  const s = setup();
  expect(await syncAmiShares(s.deps, { ...input, shares: [...input.shares, { name: 'other', amiIds: ['ami-a'], accountIds: [B] }] }))
    .toEqual({ gpu: 'synced', other: 'synced' });
  expect(s.memory.resources().find((r) => r.id === 'ami-a')?.grants).toEqual([A, B]);
  expect(s.memory.resources().find((r) => r.id === 'snap-a')?.grants).toEqual([A, B]);
});

test.each(['missing', 'encrypted', 'conflicting-read', 'discovery-denied'])('invalid complete batch causes zero writes: %s', async (condition) => {
  const s = setup();
  const resources = s.memory.resources();
  if (condition === 'missing') resources.splice(0, 1);
  if (condition === 'encrypted') resources[0].encrypted = true;
  s.deps.describeRequested = async () => resources;
  if (condition === 'conflicting-read') s.deps.discoverManaged = async () => [{ ...resources[0], tags: { 'changed': 'value' } }];
  if (condition === 'discovery-denied') s.deps.discoverManaged = async () => { throw new Error('AccessDenied'); };
  await expect(syncAmiShares(s.deps, input)).rejects.toThrow();
  expect(s.memory.writes).toEqual([]);
});

test('empty config discovers only managed cleanup resources and preserves unrelated grants', async () => {
  const s = setup();
  s.deps.describeRequested = async () => { throw new Error('empty request should never be sent'); };
  expect(await syncAmiShares(s.deps, { ...input, shares: [] })).toEqual({});
  expect(s.memory.writes).toEqual([]);
});
