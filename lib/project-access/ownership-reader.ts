import { DescribePermissionSetCommand, ListPermissionSetsCommand, ListTagsForResourceCommand, type SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { identityCenterInstanceId, isInstancePermissionSetArn } from '../access/identity-center-arns.js';
import { collectPages } from './handler.cjs';
import { projectAccessOwnerTag, type ProjectAccessOwners } from './model.cjs';

export type ListAccessGroups = (input: { IdentityStoreId: string; NextToken?: string }) => Promise<{
  Groups?: { GroupId?: string; IdentityStoreId?: string; DisplayName?: string; Description?: string }[];
  NextToken?: string;
}>;
type ListAccessPermissionSets = (input: { InstanceArn: string; NextToken?: string }, options: { abortSignal: AbortSignal }) => Promise<{
  PermissionSets?: string[]; NextToken?: string;
}>;

/** Read-only inventory. No missing/denied describe or tag read is evidence of availability. */
export async function readProjectAccessOwners(binding: { instanceArn: string; identityStoreId: string },
  { admin, listGroups, listPermissionSets = (input, options) => admin.send(new ListPermissionSetsCommand(input), options) }:
  { admin: SSOAdminClient; listGroups: ListAccessGroups; listPermissionSets?: ListAccessPermissionSets }): Promise<ProjectAccessOwners> {
  const { instanceArn: InstanceArn, identityStoreId: IdentityStoreId } = binding;
  const instanceId = identityCenterInstanceId(InstanceArn);
  if (!instanceId || !/^(?:d-[0-9a-f]{10}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(IdentityStoreId)) {
    throw new Error('invalid live Identity Center instance or store binding');
  }
  const request = () => ({ abortSignal: AbortSignal.timeout(30_000) });
  const [groups, arns] = await Promise.all([
    collectPages(async (NextToken) => {
      const page = await listGroups({ IdentityStoreId, ...(NextToken ? { NextToken } : {}) });
      if (!Array.isArray(page.Groups)) throw new Error('incomplete Identity Center group page');
      return { items: page.Groups, next: page.NextToken };
    }),
    collectPages(async (NextToken) => {
      const page = await listPermissionSets({ InstanceArn, ...(NextToken ? { NextToken } : {}) }, request());
      if (!Array.isArray(page.PermissionSets)) throw new Error('incomplete Identity Center permission-set page');
      return { items: page.PermissionSets, next: page.NextToken };
    }),
  ]);
  const seenGroups = new Set<string>();
  const groupOwners = groups.map((group) => {
    if (!group.GroupId || !group.DisplayName || group.IdentityStoreId !== IdentityStoreId || seenGroups.has(group.GroupId)) {
      throw new Error('missing, duplicate or foreign Identity Center group identity');
    }
    seenGroups.add(group.GroupId);
    return { name: group.DisplayName, description: group.Description };
  });
  if (new Set(arns).size !== arns.length || arns.some((arn) => !isInstancePermissionSetArn(arn, instanceId))) {
    throw new Error('duplicate or foreign Identity Center permission-set identity');
  }
  const sets: ProjectAccessOwners['sets'] = [];
  for (const PermissionSetArn of arns) {
    const [description, tags] = await Promise.all([
      admin.send(new DescribePermissionSetCommand({ InstanceArn, PermissionSetArn }), request()),
      collectPages(async (NextToken) => {
        const page = await admin.send(new ListTagsForResourceCommand({ InstanceArn, ResourceArn: PermissionSetArn, ...(NextToken ? { NextToken } : {}) }), request());
        if (!Array.isArray(page.Tags)) throw new Error('incomplete Identity Center permission-set tag page');
        return { items: page.Tags, next: page.NextToken };
      }),
    ]);
    const set = description.PermissionSet;
    if (set?.PermissionSetArn !== PermissionSetArn || !set.Name) throw new Error('Identity Center permission-set identity disagrees with readback');
    const markers = tags.filter(({ Key }) => Key === projectAccessOwnerTag);
    if (markers.length > 1 || markers.some(({ Value }) => !Value)) throw new Error('ambiguous Identity Center permission-set ownership tag');
    sets.push({ name: set.Name, owner: markers[0]?.Value });
  }
  return { groups: groupOwners, sets };
}
