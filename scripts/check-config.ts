import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--example')) throw new Error('Usage: pnpm config:check [--example]');
  const checkExample = args[0] === '--example';
  const config = checkExample ? (await import('../config/organization.config.example.js')).default : await loadOrganizationConfig();
  validateOrganizationConfig(config);
  // Static validation only. Deployment separately checks immutable identities
  // against native CloudFormation inventory; Git HEAD is never ownership authority.
  console.log(checkExample ? 'example organization config OK' : 'organization config OK');
} catch (error) {
  console.error('organization config INVALID');
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
