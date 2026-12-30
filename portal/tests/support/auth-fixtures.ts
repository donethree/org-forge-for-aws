import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { EntitlementReads } from '../../auth/entitlements.js';
import type { StateAccess } from '../../auth/session-store.js';

export const binding = {
  identityStoreId: 'd-1234567890',
  instanceArn: 'arn:aws:sso:::instance/ssoins-1122334455667788',
  groupId: '22222222-2222-4222-8222-222222222222',
  permissionSetArn:
    'arn:aws:sso:::permissionSet/ssoins-1122334455667788/ps-1234567890abcdef',
  orgInfraAccountId: '111122223333',
  identityCenterRegion: 'eu-west-1',
};
export const origin = 'https://forge.example.com';
export const audience = 'urn:org-forge:portal:111122223333:us-west-2';
export const acs = `${origin}/auth/saml/acs`;
export const time = 1800000000;
export const userId = '11111111-1111-4111-8111-111111111111';
export const membershipId = '33333333-3333-4333-8333-333333333333';
export const principal = { identityStoreId: binding.identityStoreId, userId };
export const assignment = {
  AccountId: binding.orgInfraAccountId,
  PermissionSetArn: binding.permissionSetArn,
  PrincipalType: 'GROUP' as const,
  PrincipalId: binding.groupId,
};
export const session = {
  origin,
  principal,
  token: 'a'.repeat(43),
  csrf: 'b'.repeat(43),
  expiresAt: time + 3600,
};
export const correlation = {
  origin,
  requestId: `_${'c'.repeat(43)}`,
  browserHash: 'e'.repeat(64),
  issuedAt: time,
  expiresAt: time + 300,
};

export function entitlementReads(): EntitlementReads {
  return {
    getUserId: async () => ({
      UserId: userId,
      IdentityStoreId: binding.identityStoreId,
    }),
    getGroupMembershipId: async () => ({
      MembershipId: membershipId,
      IdentityStoreId: binding.identityStoreId,
    }),
    listAccountAssignments: async () => ({ AccountAssignments: [assignment] }),
  };
}

type Row = Record<string, AttributeValue>;

/** Only the SDK boundary is faked. TTL deliberately never runs; transactions commit or roll back together. */
export class FakeDynamo implements StateAccess {
  private rows = new Map<string, Row>();

  getItem: StateAccess['getItem'] = async ({ Key, ConsistentRead }) => {
    if (!ConsistentRead)
      throw Error('Sign-in and revocation need strong reads');
    return { Item: this.rows.get(this.key(Key)) };
  };

  putItem: StateAccess['putItem'] = async ({ Item, ConditionExpression }) => {
    this.put(this.rows, Item, ConditionExpression);
  };

  deleteItem: StateAccess['deleteItem'] = async ({ Key }) => {
    this.rows.delete(this.key(Key));
  };

  transactWriteItems: StateAccess['transactWriteItems'] = async ({
    TransactItems,
  }) => {
    const candidate = new Map(this.rows);
    for (const operation of TransactItems ?? []) {
      if (operation.Delete) {
        const { Key, ConditionExpression, ExpressionAttributeValues } =
          operation.Delete;
        if (ConditionExpression !== 'expiresAt > :now AND origin = :origin')
          throw Error('Unexpected fake transaction');
        const id = this.key(Key);
        const row = candidate.get(id);
        if (
          !row ||
          !(
            Number(row.expiresAt.N) >
            Number(ExpressionAttributeValues?.[':now']?.N)
          ) ||
          row.origin.S !== ExpressionAttributeValues?.[':origin']?.S
        )
          throw Error('Conditional check failed');
        candidate.delete(id);
      } else if (operation.Put) {
        this.put(
          candidate,
          operation.Put.Item,
          operation.Put.ConditionExpression,
        );
      } else throw Error('Unexpected fake transaction');
    }
    this.rows = candidate;
  };

  countSessions() {
    return Array.from(this.rows.keys()).filter((id) =>
      id.startsWith('session#'),
    ).length;
  }

  private key(row: Row | undefined) {
    if (!row?.pk?.S) throw Error('Missing primary key');
    return row.pk.S;
  }

  private put(
    rows: Map<string, Row>,
    row: Row | undefined,
    condition: string | undefined,
  ) {
    const id = this.key(row);
    if (condition !== 'attribute_not_exists(pk)' || rows.has(id) || !row)
      throw Error('Conditional check failed');
    rows.set(id, row);
  }
}
