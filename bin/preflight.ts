import { createPreflightClients, identityWorkFromInventory, reportPreflightMessages, runPreflight } from '../lib/bootstrap/preflight.js';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { STSClient } from '@aws-sdk/client-sts';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { createCredentialProvider } from '../lib/bootstrap/credentials.js';
import { createManagementPreparationClients, prepareManagement } from '../lib/bootstrap/prepare-management.js';
import { parseInstallationArgs } from '../lib/bootstrap/installation-args.js';
import { toCredentialError } from '../lib/bootstrap/credentials-error.js';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';

const USAGE = `usage: pnpm org-forge:preflight -- [--profile <name>] [--bootstrap]

Read-only checks; never creates an organization or enables Identity Center.
--bootstrap checks initial-install prerequisites; bootstrap will configure missing
Identity Center delegation. Without it, steady native ownership/delegation is required.
Organization creation is bootstrap-only explicit --create-organization consent.`;

let options: ReturnType<typeof parseInstallationArgs>;
try { options = parseInstallationArgs(process.argv.slice(2), 'preflight'); }
catch (error) { console.error(error instanceof Error ? error.message : 'invalid arguments'); console.error(USAGE); process.exit(2); }
if (options.help) { console.log(USAGE); process.exit(0); }

async function main() {
  const input = await loadOrganizationConfig();
  const { default: generated } = await import('../config/organization.generated.js');
  const config = validateOrganizationConfig(input);
  const credentials = createCredentialProvider({ base: { kind: 'profile', profile: options.profile }, roles: [] });
  const sts = new STSClient({ region: config.homeRegion, credentials });
  const orgs = new OrganizationsClient({ region: config.homeRegion, credentials });
  await prepareManagement(createManagementPreparationClients({ orgs, sts }), { allowCreateOrganization: false });
  const inventory = await loadLiveInventory({
    cfn: new CloudFormationClient({ region: config.homeRegion, credentials }), orgs, sts,
    organizationName: config.organizationName, homeRegion: config.homeRegion, mode: options.bootstrap ? 'bootstrap' : 'steady',
  });
  const result = await runPreflight(config, createPreflightClients({ region: config.homeRegion, profile: options.profile, credentials: () => credentials }), {
    generated: inventory ? generatedFromInventory({ config, inventory, identityCenter: generated.identityCenter }) : undefined,
    identityWork: identityWorkFromInventory(config, inventory), mode: options.bootstrap ? 'bootstrap' : 'steady',
  });
  reportPreflightMessages(result);
  for (const p of result.pending ?? []) console.log(`pending prerequisite: ${p}`);
  if (result.ok) console.log(`preflight OK (${options.bootstrap ? 'bootstrap prerequisites' : 'steady state'}; caller ${result.callerAccountId}, root ${result.rootId}; live acceptance unverified)`);
  else process.exitCode = result.pending?.length && !result.failures.length ? 3 : 1;
}
main().catch((error) => { console.error(toCredentialError(error, options.profile, 'preflight').message); process.exitCode = 1; });
