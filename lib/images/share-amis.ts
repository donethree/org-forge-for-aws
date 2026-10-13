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
  getEbsDefaultKmsKeyId(): Promise<string>;
  setLaunchPermissions(imageId: string, add: string[], remove: string[]): Promise<void>;
  setSnapshotPermissions(snapshotId: string, add: string[], remove: string[]): Promise<void>;
}
export interface AmiShareInput {
  name: string;
  amiIds: string[];
  accountIds: string[];
}

/** Compare key IDs by trailing segment (handles raw IDs and ARNs). */
function normalizeKeyId(id: string): string {
  const afterSlash = id.split('/').pop() ?? id;
  return afterSlash.split(':').pop() ?? afterSlash;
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
 * Fails closed on missing or CMK-encrypted AMIs — CMKs are out of scope.
 */
export async function syncAmiShares(
  deps: ShareAmisDeps,
  input: { shares: AmiShareInput[] },
): Promise<Record<string, 'synced'>> {
  const result: Record<string, 'synced'> = {};
  const declared = new Map<string, Set<string>>();
  for (const share of input.shares) {
    const described = await deps.describeImages(share.amiIds);
    const byId = new Map(described.map((d) => [d.imageId, d]));
    for (const amiId of share.amiIds) {
      const desc = byId.get(amiId);
      if (!desc) {
        throw new Error(`ami share '${share.name}': AMI ${amiId} not found: recovery: verify the ID and region before retrying`);
      }
      if (desc.encrypted && desc.kmsKeyId) {
        const defaultKey = await deps.getEbsDefaultKmsKeyId();
        if (normalizeKeyId(desc.kmsKeyId) !== normalizeKeyId(defaultKey)) {
          throw new Error(`ami share '${share.name}': AMI ${amiId} uses a customer-managed key (only default EBS encryption is supported): recovery: re-encrypt or remove it`);
        }
      }
      const current = await deps.describeLaunchPermissions(amiId);
      const add = share.accountIds.filter((a) => !current.includes(a));
      const remove = current.filter((a) => !share.accountIds.includes(a));
      if (add.length > 0 || remove.length > 0) {
        await deps.setLaunchPermissions(amiId, add, remove);
      }
      await syncSnapshots(deps, desc.snapshots, share.accountIds);
      const wanted = declared.get(amiId) ?? new Set<string>();
      for (const accountId of share.accountIds) wanted.add(accountId);
      declared.set(amiId, wanted);
    }
    result[share.name] = 'synced';
  }
  const owned = await deps.describeOwnedImages();
  for (const image of owned) {
    const wanted = declared.get(image.imageId) ?? new Set<string>();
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
