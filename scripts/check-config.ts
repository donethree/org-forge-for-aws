import config from '../config/organization.config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

try {
  validateOrganizationConfig(config);
  // TODO(plan-02): diff toStableProjects(input) against the git-HEAD config
  // and run assertStableKeys before any deploy. Do not merge a deploy path
  // that skips this gate: renames must fail, never synthesize replacements.
  console.log('organization config OK');
} catch (error) {
  console.error('organization config INVALID');
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
