import { expect, test } from 'vitest';
import { DescribePermissionSetCommand, ListPermissionSetsCommand, ListTagsForResourceCommand, type SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { readProjectAccessOwners, type ListAccessGroups } from '../lib/project-access/ownership-reader.js';

const binding = { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', identityStoreId: 'd-1234567890' };
const arn = 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-1234567890abcdef';
const marker = 'org-forge:111111111111:o-example/project/old/billing/orgforge-billing-git';
const markerKey = 'org-forge:project-access-owner';

function clients({ repeat = false, wrongSet = false, permissionSetArn = arn, incomplete = '' } = {}) {
  const groupReads: unknown[] = []; const setReads: unknown[] = []; const tagReads: unknown[] = [];
  const listGroups: ListAccessGroups = async (input) => {
    groupReads.push(input);
    if (input.NextToken && incomplete === 'group') return {};
    return input.NextToken ? { Groups: [{ GroupId: '00000000-0000-4000-8000-000000000001', IdentityStoreId: binding.identityStoreId,
      DisplayName: 'billing-Dev', Description: 'org-forge:111111111111:o-example/project/old/billing/billing-Dev' }] } : { Groups: [], NextToken: 'groups-2' };
  };
  const admin = { async send(command: ListPermissionSetsCommand | DescribePermissionSetCommand | ListTagsForResourceCommand) {
    if (command instanceof ListPermissionSetsCommand) {
      setReads.push(command.input);
      if (command.input.NextToken && incomplete === 'permission-set') return {};
      return !repeat && command.input.NextToken ? { PermissionSets: [permissionSetArn] } : { PermissionSets: [], NextToken: 'sets-2' };
    }
    if (command instanceof DescribePermissionSetCommand) {
      expect(command.input).toEqual({ InstanceArn: binding.instanceArn, PermissionSetArn: permissionSetArn });
      return { PermissionSet: { Name: 'orgforge-billing-git', PermissionSetArn: wrongSet ? arn.replace('ps-', 'ps-0000') : permissionSetArn } };
    }
    expect(command).toBeInstanceOf(ListTagsForResourceCommand);
    tagReads.push(command.input);
    if (command.input.NextToken && incomplete === 'tag') return {};
    return command.input.NextToken ? { Tags: [{ Key: markerKey, Value: marker }] } : { Tags: [], NextToken: 'tags-2' };
  } } as SSOAdminClient;
  return { listGroups, admin, groupReads, setReads, tagReads };
}

test('ownership discovery reads every group, permission-set and tag page in the bound instance', async () => {
  const f = clients();
  expect(await readProjectAccessOwners(binding, f)).toEqual({
    groups: [{ name: 'billing-Dev', description: 'org-forge:111111111111:o-example/project/old/billing/billing-Dev' }],
    sets: [{ name: 'orgforge-billing-git', owner: marker }],
  });
  expect(f.groupReads).toEqual([{ IdentityStoreId: binding.identityStoreId }, { IdentityStoreId: binding.identityStoreId, NextToken: 'groups-2' }]);
  expect(f.setReads).toEqual([{ InstanceArn: binding.instanceArn }, { InstanceArn: binding.instanceArn, NextToken: 'sets-2' }]);
  expect(f.tagReads).toEqual([{ InstanceArn: binding.instanceArn, ResourceArn: arn }, { InstanceArn: binding.instanceArn, ResourceArn: arn, NextToken: 'tags-2' }]);
});

test('an installed management role without ListPermissionSets can describe all IDs listed by the delegated build', async () => {
  const { admin: delegated, listGroups, setReads } = clients();
  const { admin, tagReads } = clients();
  const send = admin.send.bind(admin);
  admin.send = ((command: DescribePermissionSetCommand | ListTagsForResourceCommand | ListPermissionSetsCommand) => {
    if (command instanceof ListPermissionSetsCommand) throw new Error('old OrgForgeDeploymentRole: denied sso:ListPermissionSets');
    return send(command as DescribePermissionSetCommand);
  }) as typeof admin.send;
  const read = await readProjectAccessOwners(binding, { admin, listGroups, listPermissionSets: (input, options) =>
    delegated.send(new ListPermissionSetsCommand(input), options) });
  expect(read.sets).toEqual([{ name: 'orgforge-billing-git', owner: marker }]);
  expect(setReads).toHaveLength(2);
  expect(tagReads).toHaveLength(2);
});

test('a repeating permission-set page stops the ownership read', async () => {
  await expect(readProjectAccessOwners(binding, clients({ repeat: true }))).rejects.toThrow(/pagination/);
});

test('a description for a different permission set cannot prove ownership', async () => {
  await expect(readProjectAccessOwners(binding, clients({ wrongSet: true }))).rejects.toThrow(/permission-set identity/);
});

test('permission-set identifiers accepted by AWS are not excluded by a local naming assumption', async () => {
  const f = clients({ permissionSetArn: arn.replace('ps-1', 'ps-.') });
  expect((await readProjectAccessOwners(binding, f)).sets).toEqual([{ name: 'orgforge-billing-git', owner: marker }]);
});

test.each(['group', 'permission-set', 'tag'])('a missing list on a later %s page does not establish ownership', async (incomplete) => {
  await expect(readProjectAccessOwners(binding, clients({ incomplete }))).rejects.toThrow(/incomplete.*page/);
});
