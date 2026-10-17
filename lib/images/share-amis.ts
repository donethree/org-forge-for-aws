export interface AmiDescription {
  imageId: string;
  snapshots: string[];
  encrypted: boolean;
  kmsKeyId?: string;
}
export interface OwnedAmi {
  imageId: string;
  snapshots: string[];
  sharedAccountIds: string[];
}
export interface ShareAmisDeps {
  describeImages(amiIds: string[]): Promise<AmiDescription[]>;
  describeOwnedImages(): Promise<OwnedAmi[]>;
  describeLaunchPermissions(imageId: string): Promise<string[]>;
  describeSnapshotPermissions(snapshotId: string): Promise<string[]>;
  setLaunchPermissions(imageId: string, add: string[], remove: string[]): Promise<void>;
  setSnapshotPermissions(snapshotId: string, add: string[], remove: string[]): Promise<void>;
}
export interface AmiShareInput {
  name: string;
  amiIds: string[];
  accountIds: string[];
}

async function syncSnapshots(deps: ShareAmisDeps, snapshots: string[], wanted: string[]): Promise<void> {
  for (const snapshotId of snapshots) {
    const current = await deps.describeSnapshotPermissions(snapshotId);
    const add = wanted.filter((a) => !current.includes(a));
    const remove = current.filter((a) => !wanted.includes(a));
    if (add.length > 0 || remove.length > 0) {
      await deps.setSnapshotPermissions(snapshotId, add, remove);
    }
  }
}

/**
 * Declarative AMI launch-permission sync. Declared shares converge exactly;
 * self-owned AMIs with principals no share declares get revoked (retirement).
 * Fails closed BEFORE any mutation on missing or encrypted AMIs — even under
 * the account default key — because cross-account sharing cannot carry KMS
 * grants for EBS-backed images (unencrypted AMIs only).
 */
export async function syncAmiShares(
  deps: ShareAmisDeps,
  input: { shares: AmiShareInput[] },
): Promise<Record<string, 'synced'>> {
  const result: Record<string, 'synced'> = {};
  // Union first: one AMI in several shares converges once, or the last
  // writer would silently drop the earlier share's accounts.
  const union = new Map<string, Set<string>>();
  for (const share of input.shares) {
    for (const amiId of share.amiIds) {
      const wanted = union.get(amiId) ?? new Set<string>();
      for (const accountId of share.accountIds) wanted.add(accountId);
      union.set(amiId, wanted);
    }
    result[share.name] = 'synced';
  }
  const amiIds = [...union.keys()];
  const described = await deps.describeImages(amiIds);
  const byId = new Map(described.map((d) => [d.imageId, d]));
  // Validate the whole batch before touching anything: a mixed batch must
  // leave every AMI untouched, never partially mutated.
  for (const amiId of amiIds) {
    const desc = byId.get(amiId);
    if (!desc) {
      const names = input.shares.filter((s) => s.amiIds.includes(amiId)).map((s) => s.name);
      throw new Error(`ami shares [${names.join(',')}]: AMI ${amiId} not found: recovery: verify the ID and region before retrying`);
    }
    const names = input.shares.filter((s) => s.amiIds.includes(amiId)).map((s) => s.name);
    if (desc.encrypted) {
      throw new Error(`ami shares [${names.join(',')}]: AMI ${amiId} has EBS-encrypted snapshots (unencrypted AMIs only; sharing cannot carry KMS grants): recovery: re-create it from unencrypted snapshots or remove it from config`);
    }
  }
  for (const amiId of amiIds) {
    const desc = byId.get(amiId)!;
    const wanted = [...(union.get(amiId) ?? [])];
    const current = await deps.describeLaunchPermissions(amiId);
    const add = wanted.filter((a) => !current.includes(a));
    const remove = current.filter((a) => !wanted.includes(a));
    if (add.length > 0 || remove.length > 0) {
      await deps.setLaunchPermissions(amiId, add, remove);
    }
    await syncSnapshots(deps, desc.snapshots, wanted);
  }
  const owned = await deps.describeOwnedImages();
  for (const image of owned) {
    const wanted = union.get(image.imageId) ?? new Set<string>();
    const remove = image.sharedAccountIds.filter((a) => !wanted.has(a));
    if (remove.length > 0) {
      await deps.setLaunchPermissions(image.imageId, [], remove);
      const snapshots = image.snapshots;
      for (const snapshotId of snapshots) {
        const current = await deps.describeSnapshotPermissions(snapshotId);
        const snapshotRemove = current.filter((a) => !wanted.has(a));
        if (snapshotRemove.length > 0) {
          await deps.setSnapshotPermissions(snapshotId, [], snapshotRemove);
        }
      }
    }
  }
  return result;
}
