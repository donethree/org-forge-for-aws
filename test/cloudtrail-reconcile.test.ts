import { expect, test, vi } from 'vitest';
import { reconcileCloudTrail, type CloudTrailReconcileDeps, type CloudTrailStatus } from '../lib/cloudtrail/reconcile.js';

const target = { partition: 'aws', organizationId: 'o-abcdefghij', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', identityCenterRegion: 'us-west-2' };
const enabled = { enabled: true, retentionDays: 180 } as const;
const now = new Date('2026-12-18T13:00:00.000Z');
const lastDelivery = new Date('2026-12-18T12:00:00.000Z');
const bucket = 'org-forge-cloudtrail-222222222222-us-west-2';
const identity = { trailArn: 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail',
  destination: `s3://${bucket}` };

function fixture(existingTrail = false, pendingOwnership = false) {
  const calls: string[] = [];
  const step = <Args extends unknown[], Result>(name: string, result: Result) => vi.fn(async (..._args: Args): Promise<Result> => {
    calls.push(name);
    return result;
  });
  const deps = {
    preflight: step<[typeof enabled], { target: typeof target; existingTrail: boolean; pendingOwnership: boolean }>(
      'preflight', { target, existingTrail, pendingOwnership }),
    applyArchive: step<[typeof target, number], { changed: boolean; bucket: string }>('archive', { changed: false, bucket }),
    tightenArchivePolicy: step<[typeof target, number], boolean>('tighten-policy', false),
    verifyArchivePolicy: step<[{ target: typeof target; archiveBucket: string }, number], void>('policy', undefined),
    ensureTrustedAccess: step<[typeof target], boolean>('trusted', false),
    applyTrail: step<[{ target: typeof target; archiveBucket: string }], boolean>('trail', false),
    verifyOwnedTrail: step<[typeof target], void>('settings', undefined),
    getTrailStatus: step<[typeof target], CloudTrailStatus>('status', { IsLogging: true, LatestDeliveryTime: lastDelivery }),
    now: vi.fn(() => now), report: vi.fn<CloudTrailReconcileDeps['report']>(),
  } satisfies CloudTrailReconcileDeps;
  return { deps, calls };
}

test('disabled performs no reads, writes, clock or reporting even if earlier runs enabled it', async () => {
  const { deps } = fixture(true);
  await expect(reconcileCloudTrail({ enabled: false, retentionDays: 60 }, deps)).resolves.toBe('skipped');
  Object.values(deps).forEach(fn => expect(fn).not.toHaveBeenCalled());
});

test('first enable after a skip proves target, deploys and verifies archive, enables trust, then applies and checks trail once', async () => {
  const { deps, calls } = fixture();
  await reconcileCloudTrail({ enabled: false }, deps);
  deps.applyArchive.mockImplementationOnce(async () => { calls.push('archive'); return { changed: true, bucket }; });
  await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('applied');
  expect(calls).toEqual(['preflight', 'archive', 'policy', 'trusted', 'trail', 'settings', 'status']);
  expect(deps.applyArchive).toHaveBeenCalledWith(target, 180);
  expect(deps.verifyArchivePolicy).toHaveBeenCalledWith({ target, archiveBucket: bucket }, 180);
  expect(deps.applyTrail).toHaveBeenCalledWith({ target, archiveBucket: bucket });
  expect(deps.getTrailStatus).toHaveBeenCalledExactlyOnceWith(target);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'info', category: 'home-region-delivery-reported',
    lastDeliveryTime: lastDelivery.toISOString() });
});

test('an unchanged owned trail checks status before writes and reuses the one observation', async () => {
  const { deps, calls } = fixture(true);
  await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('unchanged');
  expect(calls).toEqual(['preflight', 'status', 'settings', 'archive', 'policy', 'trusted', 'trail']);
  expect(deps.report).toHaveBeenCalledTimes(1);
});

test.each(['applyArchive', 'ensureTrustedAccess', 'applyTrail'] as const)('%s returning changed makes the later status authoritative', async (write) => {
  const { deps } = fixture(true);
  if (write === 'applyArchive') deps.applyArchive.mockResolvedValueOnce({ changed: true, bucket });
  else deps[write].mockResolvedValueOnce(true);
  deps.getTrailStatus.mockResolvedValueOnce({ IsLogging: true }).mockResolvedValueOnce({ IsLogging: true, LatestDeliveryTime: lastDelivery });
  await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('applied');
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(2);
  expect(deps.getTrailStatus.mock.invocationCallOrder[0]).toBeLessThan(deps[write].mock.invocationCallOrder[0]);
  expect(deps.getTrailStatus.mock.invocationCallOrder[1]).toBeGreaterThan(deps[write].mock.invocationCallOrder[0]);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ level: 'info', lastDeliveryTime: lastDelivery.toISOString() }));
});

test('promoting a matching completed CREATE receipt is a write and requires a fresh status', async () => {
  const { deps } = fixture(true, true);
  await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('applied');
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(2);
});

test.each([
  [{ IsLogging: true, LatestDeliveryError: 'private/object-key' }, 'log-delivery-error'],
  [{ IsLogging: true, LatestDigestDeliveryError: 'private/object-key' }, 'digest-delivery-error'],
  [{ IsLogging: false }, 'not-logging'],
  [{}, 'not-logging'],
] as const)('fails before any write for an existing trail with status %j and redacts AWS error strings', async (status, category) => {
  const { deps, calls } = fixture(true);
  deps.getTrailStatus.mockImplementationOnce(async () => { calls.push('status'); return { ...status, LatestDeliveryTime: lastDelivery }; });
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow(category);
  expect(calls).toEqual(['preflight', 'status']);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'error', category, lastDeliveryTime: lastDelivery.toISOString() });
});

test('unreadable status is a redacted failure, not retried or followed by any write', async () => {
  const { deps } = fixture(true);
  deps.getTrailStatus.mockRejectedValueOnce(new Error('private/object-key'));
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow('status-unreadable');
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'error', category: 'status-unreadable' });
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(1);
  expect(deps.applyArchive).not.toHaveBeenCalled();
  expect(deps.applyTrail).not.toHaveBeenCalled();
});

test('an existing trail with unverified settings fails without archive, trust or trail changes', async () => {
  const { deps } = fixture(true);
  deps.verifyOwnedTrail.mockRejectedValueOnce(new Error('unapproved selector value: private/object-key'));
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow('trail-settings-unverified');
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'error', category: 'trail-settings-unverified',
    lastDeliveryTime: lastDelivery.toISOString() });
  expect(deps.applyArchive).not.toHaveBeenCalled();
  expect(deps.ensureTrustedAccess).not.toHaveBeenCalled();
  expect(deps.applyTrail).not.toHaveBeenCalled();
});

test('archive-policy rejection blocks trusted access enablement and trail deployment', async () => {
  const { deps } = fixture();
  deps.verifyArchivePolicy.mockRejectedValueOnce(new Error('archive policy unverified'));
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow('archive policy unverified');
  expect(deps.ensureTrustedAccess).not.toHaveBeenCalled();
  expect(deps.applyTrail).not.toHaveBeenCalled();
  expect(deps.getTrailStatus).not.toHaveBeenCalled();
});

test('a mismatched applied archive physical ID cannot be handed across accounts', async () => {
  const { deps } = fixture();
  deps.applyArchive.mockResolvedValueOnce({ changed: false, bucket: 'foreign-archive' });
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow(/archive.*identity/i);
  expect(deps.verifyArchivePolicy).not.toHaveBeenCalled();
  expect(deps.ensureTrustedAccess).not.toHaveBeenCalled();
  expect(deps.applyTrail).not.toHaveBeenCalled();
});

test.each([
  [undefined, 'delivery-time-missing'],
  [new Date('2026-12-18T11:59:59.999Z'), 'delivery-time-stale'],
] as const)('warns once without polling when delivery timestamp is %s', async (LatestDeliveryTime, category) => {
  const { deps } = fixture(true);
  deps.getTrailStatus.mockResolvedValue({ IsLogging: true, LatestDeliveryTime });
  await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('unchanged');
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(1);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'warn', category,
    ...(LatestDeliveryTime ? { lastDeliveryTime: LatestDeliveryTime.toISOString() } : {}) });
});

test('a post-write delivery error fails the run without trying to repair it', async () => {
  const { deps } = fixture(true);
  deps.applyArchive.mockResolvedValueOnce({ changed: true, bucket });
  deps.getTrailStatus.mockResolvedValueOnce({ IsLogging: true, LatestDeliveryTime: lastDelivery })
    .mockResolvedValueOnce({ IsLogging: true, LatestDeliveryError: 'sensitive-details' });
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow('log-delivery-error');
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(2);
  expect(deps.applyTrail).toHaveBeenCalledTimes(1);
  expect(deps.report).toHaveBeenCalledExactlyOnceWith({ ...identity, level: 'error', category: 'log-delivery-error',
    lastDeliveryTime: lastDelivery.toISOString() });
});

test.each([false, true])('post-change settings rejection still observes status once (status also fails: %s)', async statusFails => {
  const { deps } = fixture(true);
  deps.applyTrail.mockResolvedValueOnce(true);
  deps.verifyOwnedTrail.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unapproved settings/private-key'));
  const postWriteTime = new Date('2026-12-18T12:45:00.000Z');
  deps.getTrailStatus.mockResolvedValueOnce({ IsLogging: true, LatestDeliveryTime: lastDelivery })
    .mockResolvedValueOnce({ IsLogging: true, LatestDeliveryTime: postWriteTime,
      ...(statusFails ? { LatestDeliveryError: 'private-key' } : {}) });
  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow('trail-settings-unverified');
  expect(deps.getTrailStatus).toHaveBeenCalledTimes(2);
  expect(deps.getTrailStatus.mock.invocationCallOrder[1]).toBeGreaterThan(deps.applyTrail.mock.invocationCallOrder[0]);
  const error = { ...identity, level: 'error', lastDeliveryTime: postWriteTime.toISOString() };
  expect(deps.report.mock.calls.map(([event]) => event)).toEqual([
    ...(statusFails ? [{ ...error, category: 'log-delivery-error' }] : []), { ...error, category: 'trail-settings-unverified' },
  ]);
});
