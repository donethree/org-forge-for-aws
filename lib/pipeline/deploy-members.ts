import { assumeMemberCredentials, type AssumeRoleSts } from '../bootstrap/member-account-credentials.js';
import type { runCommand } from '../bootstrap/run-command.js';

export interface MemberDeployTarget {
  name: string;
  accountId: string;
  region: string;
  stackName: string;
  extraEnv?: NodeJS.ProcessEnv;
  context?: Record<string, string>;
}

/** Sequential member deploys: assume access role, then `cdk deploy` with member env. */
export async function deployMemberStacks(
  deps: { sts: AssumeRoleSts; run: typeof runCommand },
  input: { targets: MemberDeployTarget[] },
): Promise<Record<string, 'deployed'>> {
  const result: Record<string, 'deployed'> = {};
  for (const target of input.targets) {
    const creds = await assumeMemberCredentials(deps.sts, `arn:aws:iam::${target.accountId}:role/OrganizationAccountAccessRole`);
    const env = { ...process.env, ...target.extraEnv, AWS_ACCESS_KEY_ID: creds.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: creds.AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN: creds.AWS_SESSION_TOKEN, AWS_REGION: target.region };
    try {
      const contextArgs = Object.entries(target.context ?? {}).flatMap(([k, v]) => ['-c', `${k}=${v}`]);
      await deps.run('npx', ['cdk', 'deploy', target.stackName, '--require-approval', 'never', '--region', target.region, ...contextArgs], { env, timeoutMs: 3_600_000 });
    } catch (error) {
      throw new Error(`member deploy failed for ${target.name} (${target.stackName}): ${error instanceof Error ? error.message : error}`);
    }
    result[target.name] = 'deployed';
  }
  return result;
}
