import { isDeepStrictEqual } from 'node:util';
import type { GrantIntent, ShareResource, SharingPlan } from './share-plan.js';
import { managedRecipients, OWNER_TAG, recipientTag, validateTagCapacity } from './share-tags.js';

export interface SharingWriter {
  read(resource: Pick<ShareResource, 'kind' | 'id'>): Promise<ShareResource>;
  putTags(resource: ShareResource, tags: Record<string, string>): Promise<void>;
  deleteTags(resource: ShareResource, keys: string[]): Promise<void>;
  add(resource: ShareResource, accounts: string[]): Promise<void>;
  remove(resource: ShareResource, accounts: string[]): Promise<void>;
  /** Actual intended operations let the SDK adapter dry-run the exact requests. */
  checkWrite(resource: ShareResource, intents?: readonly GrantIntent[]): Promise<void>;
}

export interface ManagedSharingDeps {
  describeRequested(ids: string[]): Promise<ShareResource[]>;
  discoverManaged(): Promise<ShareResource[]>;
  writer: SharingWriter;
}

const keyOf = (resource: Pick<ShareResource, 'kind' | 'id'>) => `${resource.kind}:${resource.id}`;

export async function executeSharingPlan(writer: SharingWriter, plan: SharingPlan): Promise<void> {
  const expected = new Map<string, ShareResource>();
  const operations = new Map<string, GrantIntent[]>();
  const ownership = (resource: ShareResource) => ({ owner: resource.tags[OWNER_TAG], recipients: managedRecipients(resource, plan.installationTag) });
  const stableRead = async (before: ShareResource): Promise<ShareResource> => {
    const now = await writer.read(before);
    if (now.kind !== before.kind || now.id !== before.id || now.ownerAccountId !== before.ownerAccountId ||
        now.encrypted !== before.encrypted || !isDeepStrictEqual(ownership(now), ownership(before))) {
      throw new Error(`sharing ownership changed on ${before.id}: concurrent write or stale plan; re-read before retrying`);
    }
    return now;
  };
  // Complete every read/capacity/authorization check before even the first tag
  // write. These checks are not a transaction or a distributed lock.
  for (const resource of plan.resources) expected.set(keyOf(resource), await stableRead(resource));
  for (const intent of plan.intents) {
    const key = keyOf(intent.resource);
    const resource = expected.get(key);
    if (!resource) throw new Error(`sharing intent refers to missing resource ${key}`);
    recipientTag(intent.accountId);
    const list = operations.get(key) ?? [];
    if (list.some((i) => i.accountId === intent.accountId)) throw new Error(`duplicate sharing intent ${key}/${intent.accountId}`);
    // A permission added externally since planning is still unmarked. It is
    // not ours to adopt, even if it happens to match the requested access.
    if (intent.action === 'add' && resource.grants.includes(intent.accountId) && !resource.tags[recipientTag(intent.accountId)]) continue;
    list.push(intent); operations.set(key, list);
  }
  for (const [key, resource] of expected) {
    const intents = operations.get(key) ?? [];
    const tags = Object.fromEntries(intents.map((i) => [recipientTag(i.accountId), i.action === 'add' ? 'pending-add' : 'pending-remove']));
    if (intents.length) tags[OWNER_TAG] = plan.installationTag;
    validateTagCapacity(resource, tags);
    if (intents.length || resource.tags[OWNER_TAG] === plan.installationTag) await writer.checkWrite(resource, intents);
  }
  // Persist every resource's intent before changing any launch/snapshot grant.
  for (const [key, intents] of operations) {
    const resource = await stableRead(expected.get(key)!);
    const owned = intents.filter((i) => i.action !== 'add' || !resource.grants.includes(i.accountId) || !!resource.tags[recipientTag(i.accountId)]);
    operations.set(key, owned);
    if (!owned.length) continue;
    const tags = { [OWNER_TAG]: plan.installationTag, ...Object.fromEntries(owned.map((i) =>
      [recipientTag(i.accountId), i.action === 'add' ? 'pending-add' : 'pending-remove'])) };
    await writer.putTags(resource, tags);
    expected.set(key, { ...resource, tags: { ...resource.tags, ...tags } });
  }
  const intents = [...operations.values()].flat();
  const ordered = [
    ...intents.filter((i) => i.action === 'add').sort((a, b) => Number(a.resource.kind === 'image') - Number(b.resource.kind === 'image')),
    ...intents.filter((i) => i.action === 'remove').sort((a, b) => Number(a.resource.kind === 'snapshot') - Number(b.resource.kind === 'snapshot')),
  ];
  for (const intent of ordered) {
    const key = keyOf(intent.resource);
    const resource = await stableRead(expected.get(key)!);
    const tag = recipientTag(intent.accountId);
    if (intent.action === 'add') {
      if (!resource.grants.includes(intent.accountId)) await writer.add(resource, [intent.accountId]);
      await writer.putTags(resource, { [tag]: 'active' });
      expected.set(key, { ...resource, tags: { ...resource.tags, [tag]: 'active' } });
    } else {
      if (resource.grants.includes(intent.accountId)) await writer.remove(resource, [intent.accountId]);
      await writer.deleteTags(resource, [tag]);
      const tags = { ...resource.tags }; delete tags[tag];
      expected.set(key, { ...resource, tags });
    }
  }
  for (const resource of expected.values()) {
    if (resource.tags[OWNER_TAG] !== plan.installationTag) continue;
    const current = await stableRead(resource);
    if (Object.keys(managedRecipients(current, plan.installationTag)).length === 0) {
      await writer.deleteTags(current, [OWNER_TAG]);
    }
  }
}
