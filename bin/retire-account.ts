import { fromIni } from '@aws-sdk/credential-providers';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient, CreateChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { IAMClient } from '@aws-sdk/client-iam';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { retireAccount } from '../lib/lifecycle/retire-account.js';
import { createRetirementAdapter, readRetirementRole } from '../lib/lifecycle/retirement-adapter.js';
import { verifyRetirementAssignmentAbsence } from '../lib/lifecycle/retirement-access.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import { persistManifest } from '../lib/inventory/manifest.js';
import { ROOT_INVENTORY_STACK } from '../lib/inventory/types.js';
import { createCredentialProvider } from '../lib/bootstrap/credentials.js';
import { waitForCloudFormation } from '../lib/bootstrap/change-sets.js';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';

const USAGE = `usage: pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --access-writers-stopped [--no-organization-identity-center] [--profile <name>]

Explicitly closes a member AWS account. This is DESTRUCTIVE and IRREVERSIBLE
after the 90-day post-closure window:
- Decommission workloads, DNS records/zones, and assignments FIRST (see RECOVERY.md).
- --decommissioned acknowledges that operator work; it does not prove decommissioning automatically.
- Verify the Identity Center primary Region, and pause and drain grant and relevant legacy bridge writers before using --access-writers-stopped. Keep them stopped until closure is requested.
- Use --no-organization-identity-center only after confirming no organization instance exists in any Region. Disabled Org Forge identity alone is not proof.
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
  const sso = new SSOAdminClient({ credentials, region });
  const err = (e: unknown, action: string): Error => toCredentialError(e, profile, action);
  const inventory = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
  if (!inventory) throw new Error('native inventory authority required for retirement');
  let latest = inventory;
  const nativeCfn = {
    async describeStacks(params: { StackName: string }) { return { Stacks: (await cfn.send(new DescribeStacksCommand(params))).Stacks }; },
    async createChangeSet(params: Record<string, unknown>) { return cfn.send(new CreateChangeSetCommand(params as never)); },
    async executeChangeSet(params: Record<string, unknown>) { return cfn.send(new ExecuteChangeSetCommand(params as never)); },
    async waitFor(state: string, params: Record<string, unknown>) { return waitForCloudFormation(cfn, state, params); },
  };
  const members = new Map<string, CloudFormationClient>();
  const memberCredentials = (accountId: string, region: string) => createCredentialProvider({ base: { kind: 'profile', profile }, roles: [
    { roleArn: `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`, region, sessionName: 'org-forge-retirement-check' },
  ] });
  let sourceIam: IAMClient | undefined;
  const result = await retireAccount(
    { ...createRetirementAdapter({ orgs, sts }),
      verifySettledAccess: (accountId) => verifyRetirementAssignmentAbsence(sso, { accountId,
        managementAccountId: latest.manifest.installation.managementAccountId,
        homeRegion: latest.manifest.installation.homeRegion,
        allowNoOrganizationInstance: args.includes('--no-organization-identity-center') && !config.identity.enabled && !(latest.manifest.targets ?? []).some((target) =>
          target.purpose === 'identity-resources' || target.purpose === 'assignments'),
      }),
      async loadInventory() {
        const current = await loadLiveInventory({ cfn, orgs, sts, organizationName: config.organizationName, homeRegion: region, mode: 'steady' });
        if (!current) throw new Error('native retirement inventory vanished'); latest = current; return current;
      },
      async persistInventory(next, expected) {
        const rootId = latest.stacks[ROOT_INVENTORY_STACK].stackId;
        await persistManifest({ async read() {
          const root = await createInventoryReader(cfn).readStack(ROOT_INVENTORY_STACK);
          if (!root) throw new Error('native retirement root vanished'); return root;
        }, async deploy(template) { await deployTemplate(nativeCfn, { stackName: ROOT_INVENTORY_STACK, templateBody: JSON.stringify(template),
          ownership: { installationId: next.installation.installationId, accountId: next.installation.managementAccountId, region, expectedStackId: rootId } }); } }, expected, next);
      },
      async readTarget(target) {
        if (target.kind === 'management') return createInventoryReader(cfn).readStack(target.stackName);
        const key = `${target.accountId}/${target.region}`;
        if (!members.has(key)) members.set(key, new CloudFormationClient({ region: target.region,
          credentials: memberCredentials(target.accountId, target.region) }));
        return createInventoryReader(members.get(key)!).readStack(target.stackName);
      },
      async readRole(arn) {
        const source = latest.accounts['foundation/source']?.accountId;
        if (!source || !arn.startsWith(`arn:aws:iam::${source}:role/`)) throw new Error('retirement trust read must target the native source account');
        sourceIam ??= new IAMClient({ region, credentials: memberCredentials(source, region) });
        return readRetirementRole(sourceIam, arn);
      },
    },
    { accountId: accountId!, confirmation: confirmation!, decommissioned: true, inventory,
      accessWritersStopped: args.includes('--access-writers-stopped'),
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
