import type { OrganizationPipelineBinding } from '../infrastructure/pipeline-binding.js';
import type { ImportedAccountDeclaration } from './contracts.js';
import { reconcileImports, type ImportReconcileDeps, type ImportRunResult } from './reconcile.js';

export const IMPORT_ACTION = 'ImportAccounts';
export const IMPORT_BUILD_PROJECT = 'OrgForgeImportAccounts';

export function importPipelineMode(binding: OrganizationPipelineBinding, declarations?: readonly ImportedAccountDeclaration[]) {
  return !declarations?.length ? 'skip' : binding.importControl === 'automatic-v1' ? 'automatic' : 'manual';
}

export function selectImportBootstrapMode(state: { controlInstalled: boolean; pipelineInstalled: boolean; pipelineClaimsAutomatic?: boolean }) {
  if (state.pipelineInstalled && !state.pipelineClaimsAutomatic) return 'legacy';
  if (state.pipelineClaimsAutomatic && !state.controlInstalled) throw new Error('pipeline claims import setup but its management control stack is missing');
  return state.controlInstalled ? 'resume' : 'install';
}

export function toImportBinding({ installationId, managementAccountId, homeRegion, orgInfraAccountId }: OrganizationPipelineBinding) {
  return { installationId, managementAccountId, organizationId: installationId.split(':')[2], homeRegion, orgInfraAccountId };
}

export async function runImportAction(deps: { open(mode: 'automatic' | 'manual'): Promise<ImportReconcileDeps> }, config: {
  importedAccounts?: readonly ImportedAccountDeclaration[]; identity: { enabled: boolean; permissions: { diagnostics: { enabled: boolean } } };
}, binding: OrganizationPipelineBinding): Promise<ImportRunResult> {
  const mode = importPipelineMode(binding, config.importedAccounts);
  if (mode === 'skip') return { ready: [], failed: [] };
  return reconcileImports(await deps.open(mode), { declarations: config.importedAccounts!, binding: toImportBinding(binding), identityEnabled: config.identity.enabled,
    diagnosticsEnabled: config.identity.permissions.diagnostics.enabled });
}
