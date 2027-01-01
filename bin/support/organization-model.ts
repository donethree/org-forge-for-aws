import { validateOrganizationConfig, type OrganizationConfig } from '../../lib/config/schema.js';
import { parseInventoryManifest } from '../../lib/inventory/types.js';
import type { AccountIdentity, ActiveAccount, CfnTemplate, InventoryManifest, InventorySnapshot } from '../../lib/inventory/types.js';

// Helper-side wire formats only. No bootstrap, CDK or deployment implementation
// is loaded; native account resource/output proof remains mandatory.
export { SUPPORTED_REGIONS as SERVICE_REGIONS } from '../../lib/config/supported-regions.js';
export type HelperConfig = OrganizationConfig;
export type HelperInventory = InventorySnapshot & { notices?: string[] };
export function parseHelperConfig(input: unknown): HelperConfig {
  return validateOrganizationConfig(input);
}

function assertAccountClassification(item: AccountIdentity, key: string): void {
  const valid = item.kind === 'foundation'
    ? /^foundation\/(org-infra|dns)$/.test(key) && item.projectKey === undefined && item.envKey === undefined
    : item.kind === 'project' && !!item.projectKey && !!item.envKey && key === `project/${item.projectKey}/${item.envKey}`;
  if (item.key !== key || !valid) throw new Error('native account key/classification disagrees');
}
export function parseHelperManifest(input: unknown): InventoryManifest {
  return parseInventoryManifest(input);
}
export function isInspectableStackStatus(status: string): boolean {
  return ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE', 'UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_FAILED',
    'UPDATE_ROLLBACK_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS', 'UPDATE_ROLLBACK_FAILED', 'UPDATE_ROLLBACK_COMPLETE'].includes(status);
}
export function selectHelperAccounts(config: HelperConfig, inventory: InventorySnapshot, mode: 'setup' | 'inspect' = 'setup'): ActiveAccount[] {
  if (config.organizationName !== inventory.manifest.installation.organizationName || config.homeRegion !== inventory.manifest.installation.homeRegion) throw new Error('immutable installation identity mismatch');
  const declarations = [
    { key: 'foundation/org-infra', accountName: config.foundation.orgInfra.accountName, email: `${config.accountEmail.localPartPrefix}+${config.foundation.orgInfra.accountName}@${config.accountEmail.domain}`, enabled: true, regions: [config.homeRegion] },
    { key: 'foundation/dns', accountName: config.foundation.dns.accountName, email: `${config.accountEmail.localPartPrefix}+${config.foundation.dns.accountName}@${config.accountEmail.domain}`, enabled: config.foundation.dns.enabled, regions: [config.homeRegion] },
    ...config.projects.flatMap((project) => [
      ...(project.environments.beta ? [{ key: 'beta', value: project.environments.beta }] : []),
      ...(project.environments.prod ? [{ key: 'prod', value: project.environments.prod }] : []),
      ...(project.environments.sandbox ?? []).map((s) => ({ key: s.name, value: s })),
    ].map((env) => ({ key: `project/${project.key}/${env.key}`, accountName: env.value.accountName, email: env.value.email, enabled: env.value.enabled,
      regions: [...new Set([config.homeRegion, ...(env.value.deployRegions ?? [])])] }))),
  ];
  return declarations.flatMap((declaration) => {
    const item: AccountIdentity | undefined = inventory.accounts[declaration.key];
    if (item) assertAccountClassification(item, declaration.key);
    if (item && (item.accountName !== declaration.accountName || item.email !== declaration.email)) throw new Error('immutable native account identity mismatch');
    if (!declaration.enabled || !item?.accountId) return [];
    if (inventory.manifest.retirements?.[item.accountId] || inventory.accountStates?.[item.accountId] !== 'ACTIVE') {
      if (mode === 'inspect') return []; // Never authorize an inactive target; unrelated targets remain inspectable.
      throw new Error(`account ${item.key} is retired or not ACTIVE; state ${inventory.accountStates?.[item.accountId] ?? 'unknown'}`);
    }
    return [{ key: item.key, accountId: item.accountId, regions: declaration.regions, ...(item.projectKey ? { projectKey: item.projectKey, envKey: item.envKey } : {}) }];
  });
}
export function validateAccountResource(template: CfnTemplate, logicalId: string, expected: AccountIdentity): void {
  const resource = template.Resources[logicalId];
  if (resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.AccountName !== expected.accountName || resource.Properties?.Email !== expected.email) throw new Error('native account resource identity mismatch');
}
