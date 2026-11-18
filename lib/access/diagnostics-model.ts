import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';

export const DIAGNOSTICS_GROUP = 'OrgForgeDiagnostics';
export const DIAGNOSTICS_PERMISSION_SET = 'OrgForgeDiagnostics';
export const DIAGNOSTICS_SESSION_HOURS = 1;

export function diagnosticsRequested(config: OrganizationConfig): boolean {
  return config.identity.enabled && config.identity.permissions.diagnostics.enabled;
}

export function diagnosticsRetained(config: OrganizationConfig, generated: GeneratedConfig): boolean {
  return diagnosticsRequested(config) || Boolean(generated.identityCenter.permissionSetArns?.[DIAGNOSTICS_PERMISSION_SET]);
}
