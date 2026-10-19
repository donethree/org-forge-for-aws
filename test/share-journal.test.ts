import { expect, test } from 'vitest';
import { executeSharingPlan } from '../lib/images/share-journal.js';
import { planShares, type ShareResource } from '../lib/images/share-plan.js';
import { sharingMemory } from './fixtures/sharing-memory.js';
import { CONSUMER_A as A, CONSUMER_B as B, IMAGES_ACCOUNT, SHARING_OWNER, sharingResources } from './fixtures/sharing.js';

const desired = [{ name: 'a', amiIds: ['ami-a'], accountIds: [A] }];
function plan(resources: ShareResource[], shares = desired) {
  return planShares({ installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT, resources, shares });
}

test('checks the complete batch before writing any tags or permissions', async () => {
  const memory = sharingMemory(sharingResources());
  await expect(executeSharingPlan({ ...memory.writer,
    async checkWrite(r) { if (r.kind === 'snapshot') throw new Error('denied'); },
  }, plan(memory.resources()))).rejects.toThrow('denied');
  expect(memory.writes).toEqual([]);
});

test('journals every intent before permissions and adds snapshot access before image launch access', async () => {
  const memory = sharingMemory(sharingResources());
  await executeSharingPlan(memory.writer, plan(memory.resources()));
  const firstPermission = memory.writes.findIndex((s) => s.startsWith('add:'));
  expect(memory.writes.slice(0, firstPermission).sort()).toEqual(['tags:ami-a', 'tags:snap-a']);
  expect(memory.writes.indexOf('add:snap-a')).toBeLessThan(memory.writes.indexOf('add:ami-a'));
  expect(memory.resources().find((r) => r.id === 'ami-a')?.tags[`org-forge:share:${A}`]).toBe('active');
});

test('recovers every post-write crash boundary without losing unmanaged grants', async () => {
  const original = sharingResources();
  for (const resource of original) resource.grants = [B];
  const reference = sharingMemory(original);
  await executeSharingPlan(reference.writer, plan(reference.resources()));
  for (let boundary = 1; boundary <= reference.writes.length; boundary++) {
    const memory = sharingMemory(original, boundary);
    await expect(executeSharingPlan(memory.writer, plan(memory.resources()))).rejects.toThrow(/crash/);
    await executeSharingPlan(memory.writer, plan(memory.resources()));
    for (const id of ['ami-a', 'snap-a']) {
      expect(memory.resources().find((r) => r.id === id)?.grants).toEqual([A, B]);
      expect(memory.resources().find((r) => r.id === id)?.tags[`org-forge:share:${A}`]).toBe('active');
    }
    expect(memory.resources().find((r) => r.id === 'ami-b')?.grants).toEqual([B]);
  }
});

test('changed empty desired config cleans every interrupted addition, including snapshot-only residue', async () => {
  const reference = sharingMemory(sharingResources());
  await executeSharingPlan(reference.writer, plan(reference.resources()));
  for (let boundary = 1; boundary <= reference.writes.length; boundary++) {
    const memory = sharingMemory(sharingResources(), boundary);
    await expect(executeSharingPlan(memory.writer, plan(memory.resources()))).rejects.toThrow(/crash/);
    await executeSharingPlan(memory.writer, plan(memory.resources(), []));
    for (const resource of memory.resources()) {
      expect(resource.grants).toEqual([]);
      expect(Object.keys(resource.tags)).toEqual([]);
    }
  }
});

test('interrupted removals keep tombstones until cleanup succeeds at every boundary', async () => {
  const initial = sharingMemory(sharingResources());
  await executeSharingPlan(initial.writer, plan(initial.resources()));
  const reference = sharingMemory(initial.resources());
  await executeSharingPlan(reference.writer, plan(reference.resources(), []));
  for (let boundary = 1; boundary <= reference.writes.length; boundary++) {
    const memory = sharingMemory(initial.resources(), boundary);
    await expect(executeSharingPlan(memory.writer, plan(memory.resources(), []))).rejects.toThrow(/crash/);
    await executeSharingPlan(memory.writer, plan(memory.resources(), []));
    expect(memory.resources().flatMap((r) => r.grants)).toEqual([]);
    expect(memory.resources().flatMap((r) => Object.keys(r.tags))).toEqual([]);
  }
});

test('desired pending-removal permission becomes active without being revoked', async () => {
  const resources = sharingResources();
  resources[0].tags = { 'org-forge:sharing-owner': SHARING_OWNER, [`org-forge:share:${A}`]: 'pending-remove' };
  resources[0].grants = [A];
  const memory = sharingMemory(resources);
  await executeSharingPlan(memory.writer, plan(memory.resources()));
  expect(memory.writes).not.toContain('remove:ami-a');
  expect(memory.resources()[0].tags[`org-forge:share:${A}`]).toBe('active');
});

test('does not claim an unmarked permission added externally after planning', async () => {
  const resources = sharingResources();
  const stale = plan(resources);
  resources[0].grants = [A]; resources[2].grants = [A];
  const memory = sharingMemory(resources);
  await executeSharingPlan(memory.writer, stale);
  expect(memory.writes).toEqual([]);
});

test('refuses conflicting ownership changes before any permission mutation', async () => {
  const resources = sharingResources(); const stale = plan(resources);
  resources[0].tags['org-forge:sharing-owner'] = 'ffffffffffffffff';
  const memory = sharingMemory(resources);
  await expect(executeSharingPlan(memory.writer, stale)).rejects.toThrow(/owner|concurrent|changed/i);
  expect(memory.writes).toEqual([]);
});
