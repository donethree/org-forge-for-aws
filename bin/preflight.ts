import { fromIni } from '@aws-sdk/credential-providers';
import { DescribeOrganizationCommand, ListRootsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { runPreflight } from '../lib/bootstrap/preflight.js';

const USAGE = `usage: pnpm org-forge:preflight -- [--profile <name>]

Read-only dry run: validates config, STS identity, organization features,
root ID, and Identity Center presence. Makes zero changes.`;

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const profileIndex = args.indexOf('--profile');
const profile = profileIndex >= 0 ? args[profileIndex + 1] : 'management';
if (profileIndex >= 0 && !profile) {
  console.error(USAGE);
  process.exit(2);
}
const region = process.env['AWS_REGION'] ?? 'us-east-1';

const sts = new STSClient({ credentials: fromIni({ profile }), region });
const orgs = new OrganizationsClient({ credentials: fromIni({ profile }), region });
const sso = new SSOAdminClient({ credentials: fromIni({ profile }), region });

const { default: input } = await import('../config/organization.config.js');
const { default: generated } = await import('../config/organization.generated.js');

const result = await runPreflight(input, {
  sts: {
    async getCallerIdentity() {
      const out = await sts.send(new GetCallerIdentityCommand({}));
      return { Account: out.Account ?? '' };
    },
  },
  orgs: {
    async describeOrganization() {
      const out = await orgs.send(new DescribeOrganizationCommand({}));
      return { FeatureSet: out.Organization?.FeatureSet ?? '' };
    },
    async listRoots() {
      const out = await orgs.send(new ListRootsCommand({}));
      return { RootId: out.Roots?.[0]?.Id ?? '' };
    },
  },
  sso: {
    async listInstances() {
      const out = await sso.send(new ListInstancesCommand({}));
      return (out.Instances ?? []).map((i) => ({ InstanceArn: i.InstanceArn }));
    },
  },
}, { generated });

for (const w of result.warnings) console.warn(`warning: ${w}`);
for (const f of result.failures) console.error(`failure: ${f}`);
if (result.ok) {
  console.log(`preflight OK (caller ${result.callerAccountId}, root ${result.rootId})`);
} else {
  process.exitCode = 1;
}
