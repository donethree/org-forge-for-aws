import { fromIni } from '@aws-sdk/credential-providers';
import { CloseAccountCommand, DescribeAccountCommand, ListAccountsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { parseGeneratedConfig } from '../lib/config/generate.js';
import { retireAccount } from '../lib/lifecycle/retire-account.js';

const USAGE = `usage: pnpm org-forge:retire-account -- --account-id <id> --confirm <id> [--profile <name>]

Explicitly closes a member AWS account. This is DESTRUCTIVE and IRREVERSIBLE
after the 90-day post-closure window:
- Decommission workloads, DNS records/zones, and assignments FIRST (see RECOVERY.md).
- Removing an env from organization.config.ts NEVER closes its account; only this command does.
- Management and foundation accounts are protected and always refused.
- Closed accounts show CLOSED for up to 90 days and are reopenable via AWS Support.
Use break-glass management credentials with MFA.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const valueOf = (flag: string): string | undefined => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
const accountId = valueOf('--account-id');
const confirmation = valueOf('--confirm');
const profile = valueOf('--profile') ?? 'management';
if (!accountId || !confirmation) {
  console.error(USAGE);
  process.exit(2);
}

async function main() {
  const orgs = new OrganizationsClient({ credentials: fromIni({ profile }), region: 'us-east-1' });
  const err = (e: unknown, action: string): Error => toCredentialError(e, profile, action);
  const { default: generatedRaw } = await import('../config/organization.generated.js');
  const generated = parseGeneratedConfig(generatedRaw);
  const caller = await new STSClient({ credentials: fromIni({ profile }), region: 'us-east-1' }).send(new GetCallerIdentityCommand({}));
  if (caller.Account !== generated.managementAccountId) throw new Error('retirement requires the recorded management-account caller');
  const protectedAccountIds = [
    generated.managementAccountId,
    generated.accountIds.orgInfra,
    generated.accountIds.source,
    ...(generated.accountIds.dns ? [generated.accountIds.dns] : []),
    ...(generated.accountIds.images ? [generated.accountIds.images] : []),
  ].filter(Boolean);
  const result = await retireAccount(
    {
      async listAccountIds() {
        const ids: string[] = [];
        let nextToken: string | undefined;
        do {
          const out = await orgs.send(new ListAccountsCommand({ NextToken: nextToken }));
          ids.push(...(out.Accounts ?? []).flatMap((account) => account.Id ? [account.Id] : []));
          nextToken = out.NextToken;
        } while (nextToken);
        return ids;
      },
      async describeAccount(id: string) {
        const out = await orgs.send(new DescribeAccountCommand({ AccountId: id })).catch((e) => {
          throw err(e, 'describe account');
        });
        return { status: out.Account?.State ?? out.Account?.Status ?? 'UNKNOWN' };
      },
      async closeAccount(id: string) {
        await orgs.send(new CloseAccountCommand({ AccountId: id })).catch((e) => {
          throw err(e, 'close account');
        });
      },
    },
    { accountId: accountId!, confirmation: confirmation!, protectedAccountIds },
  ).catch((e) => {
    throw err(e, 'retire account');
  });
  console.log(`account ${accountId}: ${result} (90-day post-closure window applies to closed accounts)`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
