import { isDeepStrictEqual } from 'node:util';
import type { AmiShareInput } from './share-amis.js';
import { managedRecipients, OWNER_TAG, recipientTag, validateTagCapacity } from './share-tags.js';

export interface ShareResource {
  kind: 'image' | 'snapshot';
  id: string;
  ownerAccountId: string;
  encrypted: boolean;
  tags: Record<string, string>;
  grants: string[];
  snapshotIds?: string[];
}
export interface GrantIntent {
  resource: Pick<ShareResource, 'kind' | 'id'>;
  accountId: string;
  action: 'add' | 'remove';
}
export interface SharingPlan {
  installationTag: string;
  resources: ShareResource[];
  intents: GrantIntent[];
}

export function planShares(input: {
  installationTag: string; imagesAccountId: string; shares: AmiShareInput[]; resources: ShareResource[];
}): SharingPlan {
  if (!/^[a-f0-9]{16}$/.test(input.installationTag) || !/^\d{12}$/.test(input.imagesAccountId)) {
    throw new Error('sharing plan requires verified installation and images-account identities');
  }
  const resources = new Map<string, ShareResource>();
  for (const resource of input.resources) {
    if (!['image', 'snapshot'].includes(resource.kind) ||
        !(resource.kind === 'image' ? /^ami-[0-9a-f]+$/ : /^snap-[0-9a-f]+$/).test(resource.id) ||
        resource.ownerAccountId !== input.imagesAccountId) throw new Error(`invalid self-owned sharing resource: ${resource.id}`);
    const key = `${resource.kind}:${resource.id}`;
    const previous = resources.get(key);
    if (previous && !isDeepStrictEqual(previous, resource)) throw new Error(`conflicting sharing reads for ${key}`);
    managedRecipients(resource, input.installationTag);
    resources.set(key, structuredClone(resource));
  }
  const desired = new Map<string, Set<string>>();
  const addDesired = (key: string, accounts: string[]) => {
    const wanted = desired.get(key) ?? new Set<string>();
    for (const id of accounts) {
      recipientTag(id);
      if (id === input.imagesAccountId) throw new Error('cannot declare the images owner as an external sharing recipient');
      wanted.add(id);
    }
    desired.set(key, wanted);
  };
  for (const share of input.shares) for (const id of share.amiIds) {
    const image = resources.get(`image:${id}`);
    if (!image || image.encrypted) throw new Error(`declared AMI ${id} is missing or encrypted: unencrypted self-owned AMIs only`);
    addDesired(`image:${id}`, share.accountIds);
    for (const snapshotId of image.snapshotIds ?? []) {
      const snapshot = resources.get(`snapshot:${snapshotId}`);
      if (!snapshot || snapshot.encrypted) throw new Error(`AMI ${id} snapshot ${snapshotId} is missing or encrypted`);
      addDesired(`snapshot:${snapshotId}`, share.accountIds);
    }
  }
  const sorted = [...resources].sort(([a], [b]) => a.localeCompare(b));
  const intents: GrantIntent[] = [];
  for (const [key, resource] of sorted) {
    const wanted = desired.get(key) ?? new Set<string>();
    const owned = managedRecipients(resource, input.installationTag);
    const required: Record<string, string> = {};
    for (const id of [...new Set([...wanted, ...Object.keys(owned)])].sort()) {
      if (wanted.has(id) && (owned[id] !== undefined || !resource.grants.includes(id))) {
        intents.push({ resource: { kind: resource.kind, id: resource.id }, accountId: id, action: 'add' });
        required[recipientTag(id)] = 'pending-add';
      } else if (!wanted.has(id) && owned[id] !== undefined) {
        intents.push({ resource: { kind: resource.kind, id: resource.id }, accountId: id, action: 'remove' });
        required[recipientTag(id)] = 'pending-remove';
      }
    }
    if (Object.keys(required).length) required[OWNER_TAG] = input.installationTag;
    validateTagCapacity(resource, required);
  }
  return { installationTag: input.installationTag, resources: sorted.map(([, resource]) => resource), intents };
}
