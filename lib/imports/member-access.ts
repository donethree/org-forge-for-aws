import { isDeepStrictEqual } from 'node:util';
import { DIAGNOSTICS_GROUP, DIAGNOSTICS_PERMISSION_SET } from '../access/diagnostics-model.js';
import { importKeySchema } from './contracts.js';
import type { ImportInstanceProof, ImportReceipt } from './inventory.js';

export const importMemberStackName = (key: string) => `OrgForgeImportMember-${importKeySchema.parse(key)}`;
export const importAssignmentStackName = (key: string) => `OrgForgeImportAccess-${importKeySchema.parse(key)}`;

export interface ImportAssignment { instanceArn: string; permissionSetArn: string; groupId: string; accountId: string }
export interface ImportIdentities { instanceArn: string; groupIds: Record<string, string>; permissionSetArns: Record<string, string> }
export interface ImportAccessInput { receipt: ImportReceipt; instance: ImportInstanceProof; identityEnabled: boolean; diagnosticsEnabled: boolean }
export interface ImportAccessDeps {
  revalidate(): Promise<void>;
  baseline(name: string, receipt: ImportReceipt, instance: ImportInstanceProof): Promise<string>;
  identities(includeDiagnostics: boolean): Promise<ImportIdentities>;
  assignments(name: string, desired: ImportAssignment[], receipt: ImportReceipt): Promise<string | undefined>;
  persist(receipt: ImportReceipt): Promise<ImportReceipt>;
}

export async function ensureImportedMemberAccess(deps: ImportAccessDeps, input: ImportAccessInput): Promise<ImportReceipt> {
  let r = input.receipt;
  if (!isDeepStrictEqual(r.instance, input.instance)) throw new Error('member access requires the checkpointed instance');
  await deps.revalidate();
  const baselineStackId = await deps.baseline(importMemberStackName(r.key), r, input.instance);
  if (r.baselineStackId && baselineStackId !== r.baselineStackId) throw new Error('import member baseline identity changed');
  if (!r.baselineStackId) r = await deps.persist({ ...r, baselineStackId, phase: 'baseline-ready' });
  const desired: ImportAssignment[] = [];
  if (input.identityEnabled) {
    const ids = await deps.identities(input.diagnosticsEnabled);
    const names = [['OrgAdmins', 'OrganizationAdmin']];
    if (input.diagnosticsEnabled) names.push([DIAGNOSTICS_GROUP, DIAGNOSTICS_PERMISSION_SET]);
    for (const [group, set] of names) {
      const groupId = ids.groupIds[group], permissionSetArn = ids.permissionSetArns[set];
      if (!groupId || !permissionSetArn) throw new Error('required native import identity is missing');
      desired.push({ instanceArn: ids.instanceArn, groupId, permissionSetArn, accountId: r.accountId });
    }
  }
  await deps.revalidate();
  const assignmentStackId = await deps.assignments(importAssignmentStackName(r.key), desired, r);
  if ((r.assignmentStackId && r.assignmentStackId !== assignmentStackId) || (desired.length && !assignmentStackId)) throw new Error('import assignment stack identity changed');
  return r.phase !== 'ready' || assignmentStackId !== r.assignmentStackId
    ? deps.persist({ ...r, assignmentStackId, phase: 'ready' }) : r;
}
