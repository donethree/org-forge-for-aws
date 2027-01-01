import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';

export const CENTRAL_STACK = 'CentralDomainStack';

export function shouldProvisionCentralZone(input: { config: OrganizationConfig; generated: GeneratedConfig }): boolean {
  const { config, generated } = input;
  return config.dns.createHostedZone && config.dns.parentDomains.length > 0 && config.foundation.dns.enabled && !!generated.accountIds.dns;
}
