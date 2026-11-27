import type { ImportBinding, ImportedAccountDeclaration } from './contracts.js';
import type { EligibleImport } from './eligibility.js';
import type { ImportInstanceProof, ImportReceipt } from './inventory.js';
import type { ImportAccessInput } from './member-access.js';

export interface ImportRunResult { ready: string[]; failed: { key: string; reason: string }[] }
export interface ImportReconcileDeps {
  qualify(declaration: ImportedAccountDeclaration): Promise<EligibleImport>;
  setup(candidate: EligibleImport): Promise<string>;
  place(eligible: EligibleImport): Promise<ImportReceipt>;
  instance(eligible: EligibleImport, receipt: ImportReceipt, stackSetId: string): Promise<{ receipt: ImportReceipt; proof: ImportInstanceProof }>;
  memberAccess(eligible: EligibleImport, input: ImportAccessInput): Promise<ImportReceipt>;
}

export async function reconcileImports(deps: ImportReconcileDeps, input: { declarations: readonly ImportedAccountDeclaration[];
  binding: ImportBinding; identityEnabled: boolean; diagnosticsEnabled: boolean }): Promise<ImportRunResult> {
  const result: ImportRunResult = { ready: [], failed: [] };
  let stackSetId: string | undefined;
  for (const declaration of input.declarations) {
    let step = 'eligibility (check invitation, state, existing ownership and parent)';
    try {
      const eligible = await deps.qualify(declaration);
      if (eligible.binding.installationId !== input.binding.installationId) throw new Error('unexpected organization binding');
      step = 'setup (verify trusted access and the fixed StackSet; legacy installs need the management upgrade)';
      stackSetId ??= await deps.setup(eligible);
      step = 'placement (check the import OU and live parent)';
      const placed = await deps.place(eligible);
      step = 'StackSet instance (check the recorded operation and reserved role ownership)';
      const { receipt, proof } = await deps.instance(eligible, placed, stackSetId);
      step = 'member access (check the baseline and assignment ownership)';
      const ready = await deps.memberAccess(eligible, { receipt, instance: proof, identityEnabled: input.identityEnabled, diagnosticsEnabled: input.diagnosticsEnabled });
      if (ready.phase !== 'ready') throw new Error('import is not ready');
      result.ready.push(declaration.key);
    } catch (error) {
      const code = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{1,60}(?:Exception|Error)$/.test(error.name) ? `: ${error.name}` : '';
      result.failed.push({ key: declaration.key, reason: `${step}${code}` });
    }
  }
  return result;
}
