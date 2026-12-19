import type { CloudTrailConfig } from './config.js';
import { cloudTrailNames, type CloudTrailTarget } from './names.js';

type EnabledCloudTrail = Extract<CloudTrailConfig, { enabled: true }>;
type TargetWithArchive = { target: CloudTrailTarget; archiveBucket: string };

export interface CloudTrailStatus {
  IsLogging?: boolean;
  LatestDeliveryError?: string;
  LatestDigestDeliveryError?: string;
  LatestDeliveryTime?: Date;
}

type Failure = 'status-unreadable' | 'not-logging' | 'log-delivery-error' | 'digest-delivery-error' | 'trail-settings-unverified';
export type CloudTrailReport = {
  trailArn: string;
  destination: string;
  lastDeliveryTime?: string;
} & (
  { level: 'error'; category: Failure | 'archive-read-denial-unverified' } |
  { level: 'warn'; category: 'delivery-time-missing' | 'delivery-time-stale' } |
  { level: 'info'; category: 'home-region-delivery-reported' | 'archive-human-reads-denied' }
);

type Preflight = { target: CloudTrailTarget } & (
  { trailFailure?: undefined; existingTrail: boolean; pendingOwnership: boolean } |
  { trailFailure: { error: Error; archiveProven: boolean } }
);

export interface CloudTrailReconcileDeps {
  /** Read-only proof of target and both native stacks, including exact pending CREATE evidence. */
  preflight(config: EnabledCloudTrail): Promise<Preflight>;
  /** Apply only when needed; true means a native stack change was executed. */
  applyArchive(target: CloudTrailTarget, retentionDays: number): Promise<{ changed: boolean; bucket: string }>;
  /** After a failed prewrite trail check: deny human archive reads without any other update. */
  tightenArchivePolicy(target: CloudTrailTarget, retentionDays: number): Promise<boolean>;
  verifyArchivePolicy(target: TargetWithArchive, retentionDays: number): Promise<void>;
  /** True when this call enabled CloudTrail trusted access. */
  ensureTrustedAccess(target: CloudTrailTarget): Promise<boolean>;
  applyTrail(target: TargetWithArchive): Promise<boolean>;
  verifyOwnedTrail(target: CloudTrailTarget): Promise<void>;
  getTrailStatus(target: CloudTrailTarget): Promise<CloudTrailStatus>;
  report(event: CloudTrailReport): void;
  now?: () => Date;
}

const oneHour = 60 * 60 * 1000;

export async function reconcileCloudTrail(config: CloudTrailConfig, deps: CloudTrailReconcileDeps): Promise<'skipped' | 'unchanged' | 'applied'> {
  if (!config.enabled) return 'skipped';

  const preflight = await deps.preflight(config);
  const { target } = preflight;
  const { bucket, trailArn } = cloudTrailNames(target);
  const identity = { trailArn, destination: `s3://${bucket}` };
  const deliveryTime = (stamp?: Date) => stamp ? { lastDeliveryTime: stamp.toISOString() } : {};
  let lastKnownDelivery: Date | undefined;
  const reportFailure = (category: Failure | 'archive-read-denial-unverified') => {
    deps.report({ ...identity, ...deliveryTime(lastKnownDelivery), level: 'error', category });
  };
  const fail = (category: Failure, detail = 'operator recovery required'): never => {
    reportFailure(category);
    throw new Error(`CloudTrail ${trailArn} → ${identity.destination}: ${category}; ${detail}`);
  };
  const observeStatus = async (): Promise<{ stamp?: Date; failure?: Failure }> => {
    let status: CloudTrailStatus;
    try {
      status = await deps.getTrailStatus(target);
    } catch {
      return { failure: 'status-unreadable' };
    }
    if (!status) return { failure: 'status-unreadable' };
    const stamp = status.LatestDeliveryTime instanceof Date && Number.isFinite(status.LatestDeliveryTime.getTime())
      ? status.LatestDeliveryTime : undefined;
    if (stamp) lastKnownDelivery = stamp;
    const failure = status.IsLogging !== true ? 'not-logging' : status.LatestDeliveryError ? 'log-delivery-error' :
      status.LatestDigestDeliveryError ? 'digest-delivery-error' : undefined;
    return { stamp, failure };
  };
  const settingsVerified = async () => {
    try {
      await deps.verifyOwnedTrail(target);
      return true;
    } catch {
      return false;
    }
  };
  const manualRecovery = 'archive human-read denial could not be verified; prompt manual recovery required';
  const verifyReadDenial = async (archiveProven: boolean, afterChange?: () => Promise<void>) => {
    let changed = false;
    let verified = false;
    if (archiveProven) {
      try {
        changed = await deps.tightenArchivePolicy(target, config.retentionDays);
        await deps.verifyArchivePolicy({ target, archiveBucket: bucket }, config.retentionDays);
        verified = true;
      } catch { /* Never present an unverified live policy as installed. */ }
    }
    if (changed && afterChange) await afterChange();
    if (!verified) reportFailure('archive-read-denial-unverified');
    else if (changed) deps.report({ ...identity, level: 'info', category: 'archive-human-reads-denied' });
    return verified;
  };

  if (preflight.trailFailure) {
    const { error, archiveProven } = preflight.trailFailure;
    // A failed identity or absence proof cannot authorize a status probe, even after an archive update.
    if (target.identityCenterRegion !== undefined || await verifyReadDenial(archiveProven)) throw error;
    throw new Error(`${error.message}; ${manualRecovery}`, { cause: error });
  }
  const { existingTrail, pendingOwnership } = preflight;

  let stamp: Date | undefined;
  if (existingTrail) {
    const status = await observeStatus();
    const failure = status.failure ?? (await settingsVerified() ? undefined : 'trail-settings-unverified');
    if (failure) {
      if (target.identityCenterRegion !== undefined) fail(failure);
      const verified = await verifyReadDenial(true, async () => {
        const after = await observeStatus();
        if (after.failure && after.failure !== failure) reportFailure(after.failure);
      });
      fail(failure, verified ? undefined : manualRecovery);
    }
    stamp = status.stamp;
  }
  const archive = await deps.applyArchive(target, config.retentionDays);
  if (archive.bucket !== bucket) throw new Error(`CloudTrail archive s3://${bucket}: physical identity mismatch; operator recovery required`);
  const targetWithArchive = { target, archiveBucket: archive.bucket };
  await deps.verifyArchivePolicy(targetWithArchive, config.retentionDays);
  const accessChanged = await deps.ensureTrustedAccess(target);
  const trailChanged = await deps.applyTrail(targetWithArchive);
  const applied = !existingTrail || pendingOwnership || archive.changed || accessChanged || trailChanged;
  if (applied) {
    const verified = await settingsVerified();
    const status = await observeStatus();
    if (!verified) {
      if (status.failure) reportFailure(status.failure);
      fail('trail-settings-unverified');
    }
    if (status.failure) fail(status.failure);
    stamp = status.stamp;
  }

  const observed = { ...identity, ...deliveryTime(lastKnownDelivery) };
  if (!stamp) deps.report({ ...observed, level: 'warn', category: 'delivery-time-missing' });
  else if ((deps.now?.() ?? new Date()).getTime() - stamp.getTime() > oneHour) {
    deps.report({ ...observed, level: 'warn', category: 'delivery-time-stale' });
  } else deps.report({ ...observed, level: 'info', category: 'home-region-delivery-reported' });
  return applied ? 'applied' : 'unchanged';
}
