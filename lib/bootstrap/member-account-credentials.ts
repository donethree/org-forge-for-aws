export interface AssumeRoleSts {
  assumeRole(params: { RoleArn: string; RoleSessionName: string }): Promise<{
    AccessKeyId?: string;
    SecretAccessKey?: string;
    SessionToken?: string;
  }>;
}

export interface AssumeMemberOpts {
  maxAttempts?: number;
  delayMs?: number;
  sessionName?: string;
}

export class RoleNotPropagated extends Error {
  constructor(roleArn: string) {
    super(`role ${roleArn} not yet propagated after bounded retries`);
    this.name = 'RoleNotPropagated';
  }
}

function isUnpropagated(error: unknown): boolean {
  const name = (error as { name?: string })?.name ?? '';
  return name === 'NoSuchEntityException' || name === 'AccessDeniedException' || /could not be found|not authorized to perform/i.test((error as Error)?.message ?? '');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Assume the initial member-account role, retrying while IAM propagation
 * catches up. Returns env-style credentials (caller merges them into the
 * child-process env). Never writes credentials to disk.
 */
export async function assumeMemberCredentials(
  sts: AssumeRoleSts,
  roleArn: string,
  opts: AssumeMemberOpts = {},
): Promise<{ AWS_ACCESS_KEY_ID: string; AWS_SECRET_ACCESS_KEY: string; AWS_SESSION_TOKEN: string }> {
  const { maxAttempts = 30, delayMs = 10_000, sessionName = 'org-forge-bootstrap' } = opts;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const creds = await sts.assumeRole({ RoleArn: roleArn, RoleSessionName: sessionName });
      if (!creds.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
        throw new Error(`assume-role for ${roleArn} returned incomplete credentials`);
      }
      return {
        AWS_ACCESS_KEY_ID: creds.AccessKeyId,
        AWS_SECRET_ACCESS_KEY: creds.SecretAccessKey,
        AWS_SESSION_TOKEN: creds.SessionToken,
      };
    } catch (error) {
      lastError = error;
      if (!isUnpropagated(error) || attempt === maxAttempts) break;
      await sleep(delayMs);
    }
  }
  if (isUnpropagated(lastError)) throw new RoleNotPropagated(roleArn);
  throw lastError;
}
