import { createPreflightClients, runPreflight } from '../lib/bootstrap/preflight.js';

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

const result = await runPreflight(input, createPreflightClients({ region: input.homeRegion, profile }), {
  generated,
});

for (const w of result.warnings) console.warn(`warning: ${w}`);
for (const f of result.failures) console.error(`failure: ${f}`);
if (result.ok) {
  console.log(`preflight OK (caller ${result.callerAccountId}, root ${result.rootId})`);
} else {
  process.exitCode = 1;
}
