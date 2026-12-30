import { expect, it } from 'vitest';
import {
  type EntitlementReads,
  isCurrentOrgAdmin,
  resolvePrincipal,
} from '../auth/entitlements.js';

export const binding = {
  identityStoreId: 'd-1234567890',
  instanceArn: 'arn:aws:sso:::instance/ssoins-1122334455667788',
  groupId: '22222222-2222-4222-8222-222222222222',
  permissionSetArn:
    'arn:aws:sso:::permissionSet/ssoins-1122334455667788/ps-1234567890abcdef',
  orgInfraAccountId: '111122223333',
  identityCenterRegion: 'eu-west-1',
};
const userId = '11111111-1111-4111-8111-111111111111';
const membershipId = '33333333-3333-4333-8333-333333333333';
const principal = { identityStoreId: binding.identityStoreId, userId };
const assignment = {
  AccountId: binding.orgInfraAccountId,
  PermissionSetArn: binding.permissionSetArn,
  PrincipalType: 'GROUP' as const,
  PrincipalId: binding.groupId,
};

function reads(overrides: Partial<EntitlementReads> = {}): EntitlementReads {
  return {
    getUserId: async (input) => {
      expect(input).toEqual({
        IdentityStoreId: binding.identityStoreId,
        AlternateIdentifier: {
          UniqueAttribute: {
            AttributePath: 'userName',
            AttributeValue: 'directory-handle',
          },
        },
      });
      return { IdentityStoreId: binding.identityStoreId, UserId: userId };
    },
    getGroupMembershipId: async (input) => {
      expect(input).toEqual({
        IdentityStoreId: binding.identityStoreId,
        GroupId: binding.groupId,
        MemberId: { UserId: userId },
      });
      return {
        IdentityStoreId: binding.identityStoreId,
        MembershipId: membershipId,
      };
    },
    listAccountAssignments: async (input) => {
      expect(input).toMatchObject({
        AccountId: binding.orgInfraAccountId,
        InstanceArn: binding.instanceArn,
        PermissionSetArn: binding.permissionSetArn,
      });
      return { AccountAssignments: [assignment] };
    },
    ...overrides,
  };
}

it('resolves only the exact signed directory username using the verified store', async () => {
  await expect(
    resolvePrincipal('directory-handle', binding, reads()),
  ).resolves.toEqual(principal);
  await expect(
    resolvePrincipal(
      'directory-handle',
      binding,
      reads({
        getUserId: async () => ({
          IdentityStoreId: 'd-0000000000',
          UserId: userId,
        }),
      }),
    ),
  ).resolves.toBeNull();
  await expect(
    resolvePrincipal(
      'directory-handle',
      binding,
      reads({
        getUserId: async () => {
          throw Error('unverifiable');
        },
      }),
    ),
  ).resolves.toBeNull();
});

it('requires direct user membership in the owned group and its exact assignment on a complete read', async () => {
  await expect(isCurrentOrgAdmin(principal, binding, reads())).resolves.toBe(
    true,
  );
  await expect(
    isCurrentOrgAdmin(
      principal,
      binding,
      reads({
        getGroupMembershipId: async () => {
          throw Error('only indirect membership');
        },
      }),
    ),
  ).resolves.toBe(false);
});

it.each([
  { PrincipalId: '99999999-9999-4999-8999-999999999999' },
  { PrincipalType: 'USER' as const, PrincipalId: userId },
  { AccountId: '999988887777' },
  { PermissionSetArn: `${binding.permissionSetArn}0` },
])('rejects a nonmatching group assignment (%o)', async (other) => {
  await expect(
    isCurrentOrgAdmin(
      principal,
      binding,
      reads({
        listAccountAssignments: async () => ({
          AccountAssignments: [{ ...assignment, ...other }],
        }),
      }),
    ),
  ).resolves.toBe(false);
});

it('follows empty pages and denies even an early match if a later page is unreadable, malformed or cyclic', async () => {
  await expect(
    isCurrentOrgAdmin(
      principal,
      binding,
      reads({
        listAccountAssignments: async ({ NextToken }) =>
          NextToken === 'next'
            ? { AccountAssignments: [assignment] }
            : { AccountAssignments: [], NextToken: 'next' },
      }),
    ),
  ).resolves.toBe(true);
  for (const next of [
    async () => {
      throw Error('delegation denied');
    },
    async () => ({ NextToken: 'next' }),
    async () => ({ AccountAssignments: [], NextToken: 'next' }),
  ]) {
    await expect(
      isCurrentOrgAdmin(
        principal,
        binding,
        reads({
          listAccountAssignments: async ({ NextToken }) =>
            NextToken
              ? next()
              : { AccountAssignments: [assignment], NextToken: 'next' },
        }),
      ),
    ).resolves.toBe(false);
  }
});
