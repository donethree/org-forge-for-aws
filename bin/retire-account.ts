import { fromIni } from '@aws-sdk/credential-providers';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { createRetirementAdapter } from '../lib/lifecycle/retirement-adapter.js';

const USAGE = `usage: pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned [--profile <name>]

Explicitly closes a member AWS account. This is DESTRUCTIVE and IRREVERSIBLE
after the 90-day post-closure window:
- Decommission workloads, DNS records/zones, and assignments FIRST (see RECOVERY.md).
- --decommissioned acknowledges that operator work; it does not prove decommissioning automatically.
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
  const value = index >= 0 ? args[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
};
const accountId = valueOf('--account-id');
const confirmation = valueOf('--confirm');
const profile = valueOf('--profile') ?? 'management';
if (!accountId || !confirmation || !args.includes('--decommissioned') || (args.includes('--profile') && !valueOf('--profile'))) {
  console.error(USAGE);
  process.exit(2);
}

async function main() {
  const { default: rawConfig } = await import('../config/organization.config.js');
  const config = validateOrganizationConfig(rawConfig);
  const credentials = fromIni({ profile });
  const region = config.homeRegion;
  const orgs = new OrganizationsClient({ credentials, region });
  const sts = new STSClient({ credentials, region });
  const cfn = new CloudFormationClient({ credentials, region });
  const err = (e: unknown, action: string): Error => toCredentialError(e, profile, action);
  const inventory = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
  if (!inventory) throw new Error('native inventory authority required for retirement');
  const result = await retireAccount(
    createRetirementAdapter({ orgs, sts }),
    { accountId: accountId!, confirmation: confirmation!, decommissioned: true, inventory,
      activeAccountIds: selectActiveAccounts(config, inventory).map((a) => a.accountId) },
  ).catch((e) => {
    throw err(e, 'retire account');
  });
  console.log(`account ${accountId}: ${result} (90-day post-closure window applies to closed accounts)`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
