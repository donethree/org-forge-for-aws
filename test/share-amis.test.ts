import { expect, test, vi } from 'vitest';
import { syncAmiShares, type ShareAmisDeps } from '../lib/images/share-amis.js';

interface FakeState {
  images?: { imageId: string; snapshots: string[]; encrypted: boolean; kmsKeyId?: string }[];
  owned?: { imageId: string; snapshots: string[]; sharedAccountIds: string[] }[];
  launch?: Record<string, string[]>;
  snapshots?: Record<string, string[]>;
  defaultKey?: string;
}

function fakeEc2(state: FakeState, calls: string[]): ShareAmisDeps {
  const fmt = (parts: (string | null)[]) => parts.filter(Boolean).join(':');
  return {
    describeImages: vi.fn().mockImplementation(async (amiIds: string[]) => {
      calls.push(`describe-images:${amiIds.join(',')}`);
      return (state.images ?? []).filter((i) => amiIds.includes(i.imageId));
    }),
    describeOwnedImages: vi.fn().mockImplementation(async () => {
      calls.push('describe-owned');
      return state.owned ?? [];
    }),
    describeLaunchPermissions: vi.fn().mockImplementation(async (imageId: string) => {
      calls.push(`describe-launch:${imageId}`);
      return state.launch?.[imageId] ?? [];
    }),
    describeSnapshotPermissions: vi.fn().mockImplementation(async (snapshotId: string) => {
      calls.push(`describe-snapshot:${snapshotId}`);
      return state.snapshots?.[snapshotId] ?? [];
    }),
    getEbsDefaultKmsKeyId: vi.fn().mockImplementation(async () => {
      calls.push('default-key');
      return state.defaultKey ?? '';
    }),
    setLaunchPermissions: vi.fn().mockImplementation(async (imageId: string, add: string[], remove: string[]) => {
      calls.push(fmt([`modify-image:${imageId}`, add.length > 0 ? `add=${add.join(',')}` : null, remove.length > 0 ? `remove=${remove.join(',')}` : null]));
    }),
    setSnapshotPermissions: vi.fn().mockImplementation(async (snapshotId: string, add: string[], remove: string[]) => {
      calls.push(fmt([`modify-snapshot:${snapshotId}`, add.length > 0 ? `add=${add.join(',')}` : null, remove.length > 0 ? `remove=${remove.join(',')}` : null]));
    }),
  };
}

test('sync adds missing and removes extra launch permissions', async () => {
  const calls: string[] = [];
  const deps = fakeEc2(
    {
      images: [{ imageId: 'ami-0abc123', snapshots: ['snap-1'], encrypted: false }],
      launch: { 'ami-0abc123': ['111111111111'] },
      snapshots: { 'snap-1': [] },
    },
    calls,
  );
  const result = await syncAmiShares(deps, { shares: [{ name: 'gpu', amiIds: ['ami-0abc123'], accountIds: ['222222222222'] }] });
  expect(result).toEqual({ gpu: 'synced' });
  expect(calls).toContain('modify-image:ami-0abc123:add=222222222222:remove=111111111111');
  expect(calls).toContain('modify-snapshot:snap-1:add=222222222222');
});

test('missing or CMK-encrypted AMI fails closed', async () => {
  const missingCalls: string[] = [];
  await expect(
    syncAmiShares(fakeEc2({ images: [] }, missingCalls), { shares: [{ name: 'g', amiIds: ['ami-0fff'], accountIds: ['2'] }] }),
  ).rejects.toThrow(/ami-0fff/);
  const cmkCalls: string[] = [];
  const cmkDeps = fakeEc2(
    {
      images: [{ imageId: 'ami-0abc123', snapshots: [], encrypted: true, kmsKeyId: 'arn:aws:kms:us-west-2:555555555555:key/aaaa' }],
      defaultKey: 'arn:aws:kms:us-west-2:555555555555:key/bbbb',
    },
    cmkCalls,
  );
  await expect(
    syncAmiShares(cmkDeps, { shares: [{ name: 'g', amiIds: ['ami-0abc123'], accountIds: ['2'] }] }),
  ).rejects.toThrow(/ami-0abc123/);
});

test('no owned images and no shares performs zero mutations', async () => {
  const calls: string[] = [];
  await syncAmiShares(fakeEc2({ owned: [] }, calls), { shares: [] });
  expect(calls.filter((c) => c.startsWith('modify'))).toEqual([]);
});

test('retiring an AMI revokes leftover principals', async () => {
  const calls: string[] = [];
  const deps = fakeEc2({ owned: [{ imageId: 'ami-0old', snapshots: ['snap-9'], sharedAccountIds: ['999999999999'] }] }, calls);
  await syncAmiShares(deps, { shares: [] });
  expect(calls).toContain('modify-image:ami-0old:remove=999999999999');
});

test('same AMI in two shares converges to the union', async () => {
  const calls: string[] = [];
  const deps = fakeEc2(
    {
      images: [{ imageId: 'ami-0abc123', snapshots: [], encrypted: false }],
      launch: { 'ami-0abc123': [] },
    },
    calls,
  );
  const result = await syncAmiShares(deps, {
    shares: [
      { name: 'a', amiIds: ['ami-0abc123'], accountIds: ['111111111111'] },
      { name: 'b', amiIds: ['ami-0abc123'], accountIds: ['222222222222'] },
    ],
  });
  expect(result).toEqual({ a: 'synced', b: 'synced' });
  expect(calls).toContain('modify-image:ami-0abc123:add=111111111111,222222222222');
});
