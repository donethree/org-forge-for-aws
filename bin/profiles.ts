import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseProfileArgs } from './support/arguments.js';
import { setupProfiles, type ProfileSetupDeps } from './support/profile-setup.js';
import { localAwsFiles } from './support/native-discovery.js';
import { profileRuntime } from './support/profile-runtime.js';
import { parseHelperConfig as validateOrganizationConfig } from './support/organization-model.js';

export const PROFILE_HELP = `usage: pnpm profiles setup --org | --org-debug | --project <key> | --project-debug <key> | --import <key> | --import-debug <key> [--dry-run] [--yes]
--org: administrator profiles only, reusing the prerequisite management role/session.
--org-debug: diagnostics profiles only; requires --org setup and deployed diagnostics access.
--project <key>: management-backed admin/Author/SourceDeploy/bridge profiles only; requires --org setup.
--project-debug <key>: project diagnostics profiles only; requires --org-debug setup, never administrator login.
--import <key>: standalone imported account administrator only; requires --org setup.
--import-debug <key>: standalone imported account diagnostics only; requires --org-debug setup, never administrator login.
New SSO session defaults: management-sso (administrator), management-debug (diagnostics).
Login prints a device-code URL: open it in the intended user's separate browser profile/private window.
No default browser is opened, no global logout is performed; existing valid sessions are preserved.
No account IDs, role ARNs or profile-name arguments required. Does not deploy AWS resources.
Use --org after installation; --org-debug is separate. Use either project command after successful organization Reconcile.
--dry-run discovers/verifies without installing config or prompting for login.
--yes accepts normal config changes, never identity confirmation or collisions.`;

export async function runProfiles(raw: string[], deps?: ProfileSetupDeps): Promise<void> {
  const args = parseProfileArgs(raw);
  if (args.help) { console.log(PROFILE_HELP); return; }
  const runtime = deps ?? profileRuntime(validateOrganizationConfig((await import('../config/organization.config.js')).default), localAwsFiles());
  await setupProfiles(args, runtime);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runProfiles(process.argv.slice(2)).catch((error) => { console.error(error instanceof Error ? error.message : 'profile setup failed'); process.exitCode = 1; });
}
