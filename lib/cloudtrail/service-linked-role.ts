import { CreateServiceLinkedRoleCommand, GetRoleCommand, ListRolesCommand, type IAMClient, type Role } from '@aws-sdk/client-iam';
import type { CloudTrailTarget } from './names.js';

const serviceName = 'cloudtrail.amazonaws.com';
const rolePath = '/aws-service-role/cloudtrail.amazonaws.com/';
const roleName = 'AWSServiceRoleForCloudTrail';
const nonBlank = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const failure = (detail: string) => new Error(`CloudTrail service-linked role: ${detail}; operator recovery required`);

function isPropagationError(error: unknown) {
  // The SDK models IAM's NoSuchEntity response as NoSuchEntityException.
  return error instanceof Error && ['NoSuchEntity', 'NoSuchEntityException', 'AccessDenied'].includes(error.name);
}

/** Establish absence only by a completed path-scoped listing, then recheck before creating. */
export async function ensureCloudTrailServiceLinkedRole(iam: Pick<IAMClient, 'send'>,
  target: Pick<CloudTrailTarget, 'partition' | 'managementAccountId'>, beforeCreate: () => Promise<void>): Promise<void> {
  const accountRoleArn = `arn:${target.partition ?? 'aws'}:iam::${target.managementAccountId}:role`;
  const arn = `${accountRoleArn}${rolePath}${roleName}`;
  const matches = (role: Role | undefined) => role?.RoleName === roleName && role.Path === rolePath && role.Arn === arn;

  let found = false;
  let marker: string | undefined;
  const seen = new Set<string>();
  for (;;) {
    let page;
    try {
      page = await iam.send(new ListRolesCommand({ PathPrefix: rolePath, ...(marker === undefined ? {} : { Marker: marker }) }));
    } catch {
      throw failure('IAM ListRoles unreadable');
    }
    if (!Array.isArray(page?.Roles) || typeof page.IsTruncated !== 'boolean') throw failure('IAM ListRoles returned malformed evidence');
    for (const role of page.Roles) {
      if (typeof role?.RoleName !== 'string' || !/^[\w+=,.@-]{1,64}$/.test(role.RoleName) ||
          !nonBlank(role.Path) || !nonBlank(role.Arn)) throw failure('IAM ListRoles returned malformed role evidence');
      const candidate = role.RoleName === roleName;
      if (!role.Path.startsWith(rolePath) || !role.Path.endsWith('/') ||
          role.Arn !== `${accountRoleArn}${role.Path}${role.RoleName}` || (candidate && !matches(role))) {
        throw failure('IAM ListRoles role identity mismatch');
      }
      if (candidate) found = true;
    }
    const next = page.Marker;
    if (!page.IsTruncated) {
      if (next !== undefined) throw failure('IAM ListRoles returned inconsistent pagination');
      break;
    }
    if (!nonBlank(next) || /[^\u0020-\u00ff]/.test(next) || seen.has(next)) throw failure('IAM ListRoles returned invalid or repeated pagination marker');
    seen.add(next);
    marker = next;
  }

  if (!found) {
    await beforeCreate();
    let result;
    try {
      result = await iam.send(new CreateServiceLinkedRoleCommand({ AWSServiceName: serviceName }));
    } catch {
      throw failure('IAM CreateServiceLinkedRole failed');
    }
    if (!matches(result?.Role)) throw failure('IAM CreateServiceLinkedRole role identity mismatch');
  }

  // Only an exact successful create permits retrying an otherwise unreadable role.
  const delays = found ? [0] : [0, 250, 500];
  for (const [attempt, delay] of delays.entries()) {
    if (delay) await new Promise<void>(resolve => setTimeout(resolve, delay));
    let result;
    try {
      result = await iam.send(new GetRoleCommand({ RoleName: roleName }));
    } catch (error) {
      if (attempt + 1 < delays.length && isPropagationError(error)) continue;
      throw failure('IAM GetRole unreadable');
    }
    if (!matches(result?.Role)) throw failure('IAM GetRole role identity mismatch');
    return;
  }
}
