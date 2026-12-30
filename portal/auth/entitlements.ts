import type {
  GetGroupMembershipIdCommandInput,
  GetGroupMembershipIdCommandOutput,
  GetUserIdCommandInput,
  GetUserIdCommandOutput,
} from '@aws-sdk/client-identitystore';
import type {
  ListAccountAssignmentsCommandInput,
  ListAccountAssignmentsCommandOutput,
} from '@aws-sdk/client-sso-admin';
import type { PortalEntitlement } from '../../lib/portal/contracts.js';

export type Principal = { identityStoreId: string; userId: string };

export interface EntitlementReads {
  getUserId(
    input: GetUserIdCommandInput,
  ): Promise<Pick<GetUserIdCommandOutput, 'IdentityStoreId' | 'UserId'>>;
  getGroupMembershipId(
    input: GetGroupMembershipIdCommandInput,
  ): Promise<
    Pick<GetGroupMembershipIdCommandOutput, 'IdentityStoreId' | 'MembershipId'>
  >;
  listAccountAssignments(
    input: ListAccountAssignmentsCommandInput,
  ): Promise<
    Pick<
      ListAccountAssignmentsCommandOutput,
      'AccountAssignments' | 'NextToken'
    >
  >;
}

const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
export const directoryIdPattern = `^(?:[0-9a-f]{10}-)?${uuidPattern}$`;
export const identityStorePattern = `^(?:d-[0-9a-f]{10}|${uuidPattern})$`;
export const instanceArnPattern =
  '^arn:aws:sso:::instance/(?:sso)?ins-[A-Za-z0-9.-]{16}$';
export const permissionSetArnPattern =
  '^arn:aws:sso:::permissionSet/(?:sso)?ins-[A-Za-z0-9.-]{16}/ps-[A-Za-z0-9.-]{16}$';
export const identityRegionPattern =
  '^(?:af|ap|ca|eu|il|me|mx|sa|us)-[a-z]+-[1-9][0-9]*$';

const matches = (pattern: string, value: unknown): value is string =>
  typeof value === 'string' && new RegExp(pattern, 'u').test(value);

export function directoryId(value: unknown): value is string {
  return matches(directoryIdPattern, value);
}

export function identityStoreId(value: unknown): value is string {
  return matches(identityStorePattern, value);
}

export function validEntitlement(binding: PortalEntitlement): boolean {
  return (
    identityStoreId(binding.identityStoreId) &&
    directoryId(binding.groupId) &&
    matches(instanceArnPattern, binding.instanceArn) &&
    matches(permissionSetArnPattern, binding.permissionSetArn) &&
    binding.permissionSetArn.split('/')[1] ===
      binding.instanceArn.split('/')[1] &&
    matches('^[0-9]{12}$', binding.orgInfraAccountId) &&
    matches(identityRegionPattern, binding.identityCenterRegion)
  );
}

export async function resolvePrincipal(
  signedSubject: string,
  binding: PortalEntitlement,
  deps: EntitlementReads,
): Promise<Principal | null> {
  if (
    !validEntitlement(binding) ||
    typeof signedSubject !== 'string' ||
    signedSubject.length < 1 ||
    signedSubject.length > 128 ||
    signedSubject !== signedSubject.trim()
  )
    return null;
  try {
    const user = await deps.getUserId({
      IdentityStoreId: binding.identityStoreId,
      AlternateIdentifier: {
        UniqueAttribute: {
          AttributePath: 'userName',
          AttributeValue: signedSubject,
        },
      },
    });
    return user.IdentityStoreId === binding.identityStoreId &&
      directoryId(user.UserId)
      ? { identityStoreId: user.IdentityStoreId, userId: user.UserId }
      : null;
  } catch {
    return null;
  }
}

export async function isCurrentOrgAdmin(
  principal: Principal,
  binding: PortalEntitlement,
  deps: EntitlementReads,
): Promise<boolean> {
  if (
    !validEntitlement(binding) ||
    principal.identityStoreId !== binding.identityStoreId ||
    !directoryId(principal.userId)
  )
    return false;
  try {
    // A membership object for this exact (group, user) pair; no group traversal.
    const membership = await deps.getGroupMembershipId({
      IdentityStoreId: binding.identityStoreId,
      GroupId: binding.groupId,
      MemberId: { UserId: principal.userId },
    });
    if (
      membership.IdentityStoreId !== binding.identityStoreId ||
      !directoryId(membership.MembershipId)
    )
      return false;

    const readTokens = new Set<string>();
    let token: string | undefined;
    let found = false;
    // A time/page-bounded reader denies on an incomplete traversal, even after a match.
    for (let page = 0; page < 50; page++) {
      const { AccountAssignments, NextToken } =
        await deps.listAccountAssignments({
          InstanceArn: binding.instanceArn,
          AccountId: binding.orgInfraAccountId,
          PermissionSetArn: binding.permissionSetArn,
          ...(token === undefined ? {} : { NextToken: token }),
        });
      if (!Array.isArray(AccountAssignments)) return false;
      for (const assignment of AccountAssignments) {
        if (
          assignment.AccountId !== binding.orgInfraAccountId ||
          assignment.PermissionSetArn !== binding.permissionSetArn ||
          !['GROUP', 'USER'].includes(assignment.PrincipalType ?? '') ||
          !directoryId(assignment.PrincipalId)
        )
          return false;
        if (
          assignment.PrincipalType === 'GROUP' &&
          assignment.PrincipalId === binding.groupId
        )
          found = true;
      }
      if (NextToken === undefined) return found;
      if (
        typeof NextToken !== 'string' ||
        !NextToken ||
        NextToken.length > 2048 ||
        readTokens.has(NextToken)
      )
        return false;
      readTokens.add(NextToken);
      token = NextToken;
    }
  } catch {
    return false;
  }
  return false;
}
