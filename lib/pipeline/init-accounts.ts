import { assumeMemberCredentials, type AssumeRoleSts } from '../bootstrap/member-account-credentials.js';
import { ensureMemberCdkBootstrap, type ToolkitCfn } from '../bootstrap/ensure-cdk-bootstrap.js';
import type { runCommand } from '../bootstrap/run-command.js';

export interface InitAccountsDeps {
  sts: AssumeRoleSts;
  cfnFor(env: NodeJS.ProcessEnv): ToolkitCfn;
  run: typeof runCommand;
  deployBaseline(accountId: string, env: NodeJS.ProcessEnv): Promise<void>;
  baselinePresent(accountId: string): Promise<boolean>;
}

export interface InitAccountsInput {
  accounts: { name: string; accountId: string }[];
  region: string;
}

/** Initialize member accounts sequentially: assume → CDK bootstrap → baseline (only when absent). */
export async function initAccounts(
  deps: InitAccountsDeps,
  input: InitAccountsInput,
): Promise<Record<string, 'initialized' | 'already-initialized'>> {
  const result: Record<string, 'initialized' | 'already-initialized'> = {};
  for (const account of input.accounts) {
    const env = {
      ...process.env,
      ...(await assumeMemberCredentials(deps.sts, `arn:aws:iam::${account.accountId}:role/OrganizationAccountAccessRole`)),
      AWS_REGION: input.region,
    };
    const bootstrap = await ensureMemberCdkBootstrap({ cfn: deps.cfnFor(env), run: deps.run }, { accountId: account.accountId, region: input.region, memberEnv: env });
    if (bootstrap === 'already-bootstrapped' && (await deps.baselinePresent(account.accountId))) {
      result[account.name] = 'already-initialized';
      continue;
    }
    await deps.deployBaseline(account.accountId, env);
    result[account.name] = 'initialized';
  }
  return result;
}
