import config from '../config/organization.config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

try {
  validateOrganizationConfig(config);
  // Static validation only. Deployment separately checks immutable identities
  // against native CloudFormation inventory; Git HEAD is never ownership authority.
  console.log('organization config OK');
} catch (error) {
  console.error('organization config INVALID');
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
