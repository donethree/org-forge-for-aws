import { assumeMemberCredentials, type AssumeRoleSts } from '../bootstrap/member-account-credentials.js';
import { ensureMemberCdkBootstrap, type ToolkitCfn } from '../bootstrap/ensure-cdk-bootstrap.js';
import type { runCommand } from '../bootstrap/run-command.js';

export interface InitAccountsDeps {
  sts: AssumeRoleSts;
  cfnFor(env: NodeJS.ProcessEnv, region: string): ToolkitCfn;
  run: typeof runCommand;
  deployBaseline(accountId: string, env: NodeJS.ProcessEnv, context: Record<string, string>): Promise<void>;
  baselinePresent(accountId: string): Promise<boolean>;
}

export interface InitAccountsInput {
  accounts: { name: string; accountId: string; projectKey?: string; regions?: string[] }[];
  /** Primary (home) region: baseline target and first bootstrap pass. */
  defaultRegion: string;
}

/**
 * Initialize member accounts sequentially. The CDK toolkit is bootstrapped in
 * the home region plus every extra deploy region, while the MemberBaseline
 * stack (whose ECR grants are home-region scoped) deploys once, in the home
 * region only.
 */
export async function initAccounts(
  deps: InitAccountsDeps,
  input: InitAccountsInput,
): Promise<Record<string, 'initialized' | 'already-initialized'>> {
  const result: Record<string, 'initialized' | 'already-initialized'> = {};
  for (const account of input.accounts) {
    const regions = [input.defaultRegion, ...(account.regions ?? []).filter((r) => r !== input.defaultRegion)];
    const envs = new Map<string, NodeJS.ProcessEnv>();
    for (const region of regions) {
      const env = {
        ...process.env,
        ...(await assumeMemberCredentials(deps.sts, `arn:aws:iam::${account.accountId}:role/OrganizationAccountAccessRole`)),
        AWS_REGION: region,
      };
      envs.set(region, env);
      await ensureMemberCdkBootstrap({ cfn: deps.cfnFor(env, region), run: deps.run }, { accountId: account.accountId, region, memberEnv: env });
    }
    const homeEnv = envs.get(input.defaultRegion)!;
    if (!account.projectKey && (await deps.baselinePresent(account.accountId))) {
      result[account.name] = 'already-initialized';
      continue;
    }
    await deps.deployBaseline(account.accountId, homeEnv, account.projectKey ? { projectKey: account.projectKey } : {});
    result[account.name] = 'initialized';
  }
  return result;
}
