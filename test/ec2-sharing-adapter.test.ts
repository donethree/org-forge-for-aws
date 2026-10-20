import { expect, test } from 'vitest';
import type { EC2Client } from '@aws-sdk/client-ec2';
import { createSharingAdapter } from '../lib/images/ec2-sharing-adapter.js';
import { CONSUMER_A as A, CONSUMER_B as B, IMAGES_ACCOUNT, SHARING_OWNER } from './fixtures/sharing.js';

function fakeClient() {
  const calls: { name: string; input: any }[] = [];
  const owner = [{ Key: 'org-forge:sharing-owner', Value: SHARING_OWNER }];
  const image = (id: string) => ({ ImageId: id, OwnerId: IMAGES_ACCOUNT, Tags: owner,
    BlockDeviceMappings: [{ Ebs: { SnapshotId: 'snap-a', Encrypted: false } }] });
  const client = { async send(command: any) {
    const input = command.input; const name = command.constructor.name;
    calls.push({ name, input });
    if (input.DryRun) throw Object.assign(new Error('authorized dry run'), { name: 'DryRunOperation' });
    if (name === 'DescribeImagesCommand') {
      if (input.ImageIds) {
        if (!input.ImageIds.length) throw new Error('empty IDs would enumerate public images');
        return { Images: input.ImageIds.map(image) };
      }
      return input.NextToken ? { Images: [image('ami-b')] } : { Images: [image('ami-a')], NextToken: 'images-next' };
    }
    if (name === 'DescribeSnapshotsCommand') {
      const snapshot = (id: string) => ({ SnapshotId: id, OwnerId: IMAGES_ACCOUNT, Encrypted: false, Tags: owner });
      if (input.SnapshotIds) return { Snapshots: input.SnapshotIds.map(snapshot) };
      return input.NextToken ? { Snapshots: [snapshot('snap-b')] } : { Snapshots: [snapshot('snap-a')], NextToken: 'snapshots-next' };
    }
    if (name === 'ModifySnapshotAttributeCommand' && input.CreateVolumePermission.Add && input.CreateVolumePermission.Remove) {
      throw new Error('EC2 rejects simultaneous Add/Remove');
    }
    if (name === 'DescribeImageAttributeCommand') return { LaunchPermissions: [{ UserId: B }, { Group: 'all' }] };
    if (name === 'DescribeSnapshotAttributeCommand') return { CreateVolumePermissions: [{ UserId: B }] };
    return {};
  } } as unknown as EC2Client;
  return { client, calls };
}

test('empty requested images never send an unrestricted DescribeImages request', async () => {
  const { client, calls } = fakeClient();
  expect(await createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT }).describeRequested([])).toEqual([]);
  expect(calls).toEqual([]);
});

test('discovery paginates tagged images and discovers managed snapshots independently', async () => {
  const { client, calls } = fakeClient();
  const result = await createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT }).discoverManaged();
  expect(result.map((r) => `${r.kind}:${r.id}`).sort()).toEqual(['image:ami-a', 'image:ami-b', 'snapshot:snap-a', 'snapshot:snap-b']);
  for (const call of calls.filter((c) => c.name === 'DescribeImagesCommand' || c.name === 'DescribeSnapshotsCommand')) {
    expect(call.input.Filters).toContainEqual({ Name: 'tag:org-forge:sharing-owner', Values: [SHARING_OWNER] });
    expect(call.input.Owners ?? call.input.OwnerIds).toEqual(['self']);
  }
  expect(calls.some((c) => c.input.NextToken === 'images-next')).toBe(true);
  expect(calls.some((c) => c.input.NextToken === 'snapshots-next')).toBe(true);
  expect(result.find((r) => r.id === 'ami-a')?.grants).toEqual([B, 'group:all']);
});

test('snapshot add/remove use distinct operations and exact requests can be dry-run checked', async () => {
  const { client, calls } = fakeClient();
  const adapter = createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT });
  const resource = (await adapter.describeRequested(['ami-a'])).find((r) => r.kind === 'snapshot')!;
  expect(calls.find((c) => c.name === 'DescribeImagesCommand')?.input.Owners).toEqual(['self']);
  await adapter.writer.checkWrite(resource, [
    { resource: { kind: 'snapshot', id: 'snap-a' }, action: 'add', accountId: A },
    { resource: { kind: 'snapshot', id: 'snap-a' }, action: 'remove', accountId: B },
  ]);
  await adapter.writer.add(resource, [A]); await adapter.writer.remove(resource, [B]);
  const modifications = calls.filter((c) => c.name === 'ModifySnapshotAttributeCommand');
  expect(modifications.some((c) => c.input.DryRun)).toBe(true);
  for (const call of modifications) {
    expect(!!call.input.CreateVolumePermission.Add !== !!call.input.CreateVolumePermission.Remove).toBe(true);
  }
  expect(modifications.filter((c) => !c.input.DryRun).map((c) => c.input.CreateVolumePermission))
    .toEqual([{ Add: [{ UserId: A }] }, { Remove: [{ UserId: B }] }]);
});

test('tag requests affect only explicit journal keys, not unrelated user tags', async () => {
  const { client, calls } = fakeClient();
  const adapter = createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT });
  const resource = (await adapter.describeRequested(['ami-a']))[0];
  resource.tags['business-owner'] = 'someone-else';
  await adapter.writer.putTags(resource, { [`org-forge:share:${A}`]: 'active' });
  await adapter.writer.deleteTags(resource, [`org-forge:share:${A}`]);
  expect(calls.find((c) => c.name === 'CreateTagsCommand')?.input).toEqual({ Resources: ['ami-a'], Tags: [{ Key: `org-forge:share:${A}`, Value: 'active' }] });
  expect(calls.find((c) => c.name === 'DeleteTagsCommand')?.input).toEqual({ Resources: ['ami-a'], Tags: [{ Key: `org-forge:share:${A}` }] });
});

test.each(['AccessDenied', 'repeated-token'])('incomplete managed discovery is an error, never empty success: %s', async (condition) => {
  const client = { async send(command: any) {
    if (condition === 'AccessDenied') throw new Error('AccessDenied');
    return command.constructor.name === 'DescribeImagesCommand' ? { Images: [], NextToken: 'loop' } : { Snapshots: [] };
  } } as unknown as EC2Client;
  await expect(createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT }).discoverManaged()).rejects.toThrow();
});

test('authorization errors are never treated as successful dry-run validation', async () => {
  const { client } = fakeClient();
  const resource = (await createSharingAdapter(client, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT }).describeRequested(['ami-a']))[0];
  const denied = { async send() { throw Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }); } } as unknown as EC2Client;
  await expect(createSharingAdapter(denied, { installationTag: SHARING_OWNER, imagesAccountId: IMAGES_ACCOUNT }).writer.checkWrite(resource, []))
    .rejects.toThrow('denied');
});
