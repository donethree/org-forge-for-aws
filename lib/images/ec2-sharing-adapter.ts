import {
  CreateTagsCommand, DeleteTagsCommand, DescribeImageAttributeCommand, DescribeImagesCommand,
  DescribeSnapshotAttributeCommand, DescribeSnapshotsCommand, ModifyImageAttributeCommand, ModifySnapshotAttributeCommand,
  type EC2Client, type Image, type Snapshot, type Tag,
} from '@aws-sdk/client-ec2';
import type { ManagedSharingDeps } from './share-journal.js';
import type { ShareResource } from './share-plan.js';
import { OWNER_TAG, recipientTag } from './share-tags.js';

async function pages<T>(read: (token?: string) => Promise<{ items: T[]; next?: string }>): Promise<T[]> {
  const result: T[] = []; const seen = new Set<string>(); let token: string | undefined;
  do {
    const page = await read(token); result.push(...page.items); token = page.next;
    if (token && seen.has(token)) throw new Error('EC2 repeated pagination token: refusing incomplete discovery');
    if (token) seen.add(token);
  } while (token);
  return result;
}
const tagMap = (tags?: Tag[]) => Object.fromEntries((tags ?? []).map((t) => [t.Key ?? '', t.Value ?? '']));
const grants = (values?: { UserId?: string; Group?: string }[]) => [...new Set((values ?? []).flatMap((v) =>
  v.UserId ? [v.UserId] : v.Group ? [`group:${v.Group}`] : []))].sort();

export function createSharingAdapter(client: EC2Client, input: {
  installationTag: string; imagesAccountId: string;
}): ManagedSharingDeps {
  const filter = [{ Name: `tag:${OWNER_TAG}`, Values: [input.installationTag] }];
  const selfOwned = (id: string | undefined, owner: string | undefined): string => {
    if (!id || owner !== input.imagesAccountId) throw new Error(`sharing resource ${id ?? 'missing ID'} is not self-owned`);
    return id;
  };
  const describeImages = (ids?: string[]) => pages<Image>(async (token) => {
    const page = await client.send(new DescribeImagesCommand({ Owners: ['self'],
      ...(ids ? { ImageIds: ids } : { Filters: filter }), ...(token ? { NextToken: token } : {}) }));
    return { items: page.Images ?? [], next: page.NextToken };
  });
  const describeSnapshots = (ids?: string[]) => pages<Snapshot>(async (token) => {
    const page = await client.send(new DescribeSnapshotsCommand({ OwnerIds: ['self'],
      ...(ids ? { SnapshotIds: ids } : { Filters: filter }), ...(token ? { NextToken: token } : {}) }));
    return { items: page.Snapshots ?? [], next: page.NextToken };
  });
  const imageResource = async (image: Image): Promise<ShareResource> => {
    const id = selfOwned(image.ImageId, image.OwnerId);
    const permissions = await client.send(new DescribeImageAttributeCommand({ ImageId: id, Attribute: 'launchPermission' }));
    return { kind: 'image', id, ownerAccountId: image.OwnerId!, tags: tagMap(image.Tags),
      grants: grants(permissions.LaunchPermissions), encrypted: (image.BlockDeviceMappings ?? []).some((b) => b.Ebs?.Encrypted === true),
      snapshotIds: [...new Set((image.BlockDeviceMappings ?? []).flatMap((b) => b.Ebs?.SnapshotId ? [b.Ebs.SnapshotId] : []))].sort() };
  };
  const snapshotResource = async (snapshot: Snapshot): Promise<ShareResource> => {
    const id = selfOwned(snapshot.SnapshotId, snapshot.OwnerId);
    if (typeof snapshot.Encrypted !== 'boolean') throw new Error(`missing snapshot encryption metadata: ${id}`);
    const permissions = await client.send(new DescribeSnapshotAttributeCommand({ SnapshotId: id, Attribute: 'createVolumePermission' }));
    return { kind: 'snapshot', id, ownerAccountId: snapshot.OwnerId!, tags: tagMap(snapshot.Tags),
      grants: grants(permissions.CreateVolumePermissions), encrypted: snapshot.Encrypted };
  };
  const modify = async (resource: ShareResource, action: 'add' | 'remove', accounts: string[], dryRun = false) => {
    if (!accounts.length) return;
    for (const id of accounts) recipientTag(id);
    const change = { [action === 'add' ? 'Add' : 'Remove']: accounts.map((UserId) => ({ UserId })) };
    const check = dryRun ? { DryRun: true } : {};
    if (resource.kind === 'image') await client.send(new ModifyImageAttributeCommand({ ImageId: resource.id, LaunchPermission: change, ...check }));
    else await client.send(new ModifySnapshotAttributeCommand({ SnapshotId: resource.id, CreateVolumePermission: change, ...check }));
  };
  const dry = async (operation: () => Promise<unknown>) => {
    try { await operation(); } catch (error) {
      if (error instanceof Error && error.name === 'DryRunOperation') return;
      throw error;
    }
    throw new Error('EC2 dry-run did not confirm authorization');
  };
  return {
    async describeRequested(ids) {
      const unique = [...new Set(ids)];
      if (!unique.length) return [];
      const images: ShareResource[] = [];
      for (let n = 0; n < unique.length; n += 200) {
        for (const image of await describeImages(unique.slice(n, n + 200))) images.push(await imageResource(image));
      }
      if (images.length !== unique.length || images.some((r) => !unique.includes(r.id))) throw new Error('requested AMI missing or unexpected image returned');
      const snapshotIds = [...new Set(images.flatMap((r) => r.snapshotIds ?? []))];
      const snapshots: ShareResource[] = [];
      for (let n = 0; n < snapshotIds.length; n += 200) {
        for (const snapshot of await describeSnapshots(snapshotIds.slice(n, n + 200))) snapshots.push(await snapshotResource(snapshot));
      }
      if (snapshots.length !== snapshotIds.length || snapshots.some((r) => !snapshotIds.includes(r.id))) throw new Error('requested backing snapshot missing');
      return [...images, ...snapshots];
    },
    async discoverManaged() {
      const resources: ShareResource[] = [];
      for (const image of await describeImages()) resources.push(await imageResource(image));
      for (const snapshot of await describeSnapshots()) resources.push(await snapshotResource(snapshot));
      if (resources.some((r) => r.tags[OWNER_TAG] !== input.installationTag)) throw new Error('filtered EC2 discovery returned unowned resources');
      return resources;
    },
    writer: {
      async read(resource) {
        if (resource.kind === 'image') {
          const found = await describeImages([resource.id]);
          if (found.length !== 1 || found[0].ImageId !== resource.id) throw new Error(`managed AMI unavailable: ${resource.id}`);
          return imageResource(found[0]);
        }
        const found = await describeSnapshots([resource.id]);
        if (found.length !== 1 || found[0].SnapshotId !== resource.id) throw new Error(`managed snapshot unavailable: ${resource.id}`);
        return snapshotResource(found[0]);
      },
      async putTags(resource, tags) {
        await client.send(new CreateTagsCommand({ Resources: [resource.id], Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }));
      },
      async deleteTags(resource, keys) {
        if (keys.length) await client.send(new DeleteTagsCommand({ Resources: [resource.id], Tags: keys.map((Key) => ({ Key })) }));
      },
      async add(resource, accounts) { await modify(resource, 'add', accounts); },
      async remove(resource, accounts) { await modify(resource, 'remove', accounts); },
      async checkWrite(resource, intents = []) {
        if (intents.length) await dry(() => client.send(new CreateTagsCommand({ Resources: [resource.id], DryRun: true,
          Tags: [{ Key: OWNER_TAG, Value: input.installationTag }, ...intents.map((i) => ({ Key: recipientTag(i.accountId), Value: i.action === 'add' ? 'pending-add' : 'pending-remove' }))] })));
        await dry(() => client.send(new DeleteTagsCommand({ Resources: [resource.id], DryRun: true,
          Tags: [{ Key: OWNER_TAG }, ...intents.map((i) => ({ Key: recipientTag(i.accountId) }))] })));
        const additions = intents.filter((i) => i.action === 'add' && !resource.grants.includes(i.accountId)).map((i) => i.accountId);
        const removals = intents.filter((i) => i.action === 'remove' && resource.grants.includes(i.accountId)).map((i) => i.accountId);
        if (additions.length) await dry(() => modify(resource, 'add', additions, true));
        if (removals.length) await dry(() => modify(resource, 'remove', removals, true));
      },
    },
  };
}
