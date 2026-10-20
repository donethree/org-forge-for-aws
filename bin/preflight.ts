import { createPreflightClients, identityWorkFromInventory, runPreflight } from '../lib/bootstrap/preflight.js';
import { fromIni } from '@aws-sdk/credential-providers';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

const USAGE = `usage: pnpm org-forge:preflight -- [--profile <name>]

Read-only dry run: validates config, STS identity, organization features,
root ID, and Identity Center presence. Makes zero changes. Clients target
the configured homeRegion, not the shell's AWS_REGION.`;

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

// Config resolves FIRST so client region comes from the configuration, not
// from ambient environment variables.
const { default: input } = await import('../config/organization.config.js');
const { default: generated } = await import('../config/organization.generated.js');
const config = validateOrganizationConfig(input);
const credentials = fromIni({ profile });
const inventory = await loadLiveInventory({
  cfn: new CloudFormationClient({ region: config.homeRegion, credentials }),
  orgs: new OrganizationsClient({ region: config.homeRegion, credentials }),
  sts: new STSClient({ region: config.homeRegion, credentials }),
  organizationName: config.organizationName, homeRegion: config.homeRegion, mode: 'bootstrap',
});

const result = await runPreflight(config, createPreflightClients({ region: config.homeRegion, profile }), {
  generated: inventory ? generatedFromInventory({ config, inventory, identityCenter: generated.identityCenter }) : undefined,
  identityWork: identityWorkFromInventory(config, inventory),
});

for (const w of result.warnings) console.warn(`warning: ${w}`);
for (const f of result.failures) console.error(`failure: ${f}`);
if (result.ok) {
  console.log(`preflight OK (caller ${result.callerAccountId}, root ${result.rootId})`);
} else {
  process.exitCode = 1;
}
