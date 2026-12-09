import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseProfileArgs } from './support/arguments.js';
import { setupProfiles, type ProfileSetupDeps } from './support/profile-setup.js';
import { localAwsFiles } from './support/native-discovery.js';
import { profileRuntime } from './support/profile-runtime.js';
import { parseHelperConfig as validateOrganizationConfig } from './support/organization-model.js';
import { setupDirectProjectProfiles, type DirectProjectProfileDeps } from './support/project-profile-setup.js';
import { projectProfileRuntime } from './support/project-profile-runtime.js';

export const PROFILE_HELP = `usage: pnpm profiles setup --org | --org-debug | --project <key> | --project-debug <key> | --import <key> | --import-debug <key> [--dry-run] [--yes]
--org: administrator profiles only, reusing the prerequisite management role/session.
--org-debug: diagnostics profiles only; requires --org setup and deployed diagnostics access.
--project <key>: direct SSO for this project's assigned Git, PR maintainer and environment admin roles.
--project-debug <key>: direct SSO for this project's assigned environment debug roles.
Project targets: --source-account <id> (Git/merge) and/or repeat --env-account <key>=<id>[@<region>].
Project debug requires environment targets only. --alias <alias> overrides the default project key.
Project login: --sso-session <name> or --sso-start-url <url> --sso-region <region>; no --org setup required.
--import <key>: standalone imported account administrator only; requires --org setup.
--import-debug <key>: standalone imported account diagnostics only; requires --org-debug setup, never administrator login.
New SSO session defaults: management-sso (administrator), management-debug (diagnostics).
Login prints a device-code URL: open it in the intended user's separate browser profile/private window.
No default browser is opened, no global logout is performed; existing valid sessions are preserved.
Organization and import setup do not require account ID arguments. Setup does not deploy AWS resources.
Use --org after installation; --org-debug is separate. Use either project command after successful organization Reconcile.
--dry-run on project commands previews candidates offline; other scopes discover/verify without changes.
--yes accepts normal config changes, never identity confirmation or collisions.`;

export async function runProfiles(raw: string[], deps?: ProfileSetupDeps | { project: DirectProjectProfileDeps }): Promise<void> {
  const args = parseProfileArgs(raw);
  if (args.help) { console.log(PROFILE_HELP); return; }
  if (args.scope.project) {
    await setupDirectProjectProfiles(args, deps && 'project' in deps ? deps.project : projectProfileRuntime(localAwsFiles()));
    return;
  }
  const runtime = deps && !('project' in deps) ? deps : profileRuntime(validateOrganizationConfig((await import('../config/organization.config.js')).default), localAwsFiles());
  await setupProfiles(args, runtime);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runProfiles(process.argv.slice(2)).catch((error) => { console.error(error instanceof Error ? error.message : 'profile setup failed'); process.exitCode = 1; });
}
