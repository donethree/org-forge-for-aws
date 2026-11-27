import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { CfnTemplate, OwnedStackSnapshot } from '../inventory/types.js';
import { IMPORT_INSTALLATION_TAG, importAccountIdSchema, importKeySchema, importOuNameSchema, type ImportBinding } from './contracts.js';

export const importRootIdSchema = z.string().regex(/^r-[a-z0-9]{4,32}$/);
const ouIdSchema = z.string().regex(/^ou-[a-z0-9]{4,32}-[a-z0-9]{8,32}$/);
const stackArn = z.string().regex(/^arn:aws:cloudformation:[a-z0-9-]+:\d{12}:stack\/[A-Za-z][A-Za-z0-9-]*\/[0-9a-f-]+$/);
const instanceTarget = z.strictObject({ stackSetId: z.string().min(1), accountId: importAccountIdSchema, ouId: ouIdSchema, region: z.string().min(1) });
const attempt = z.strictObject({ target: instanceTarget, operationId: z.string().regex(/^[a-zA-Z0-9-]{1,128}$/) });
export const importRoleIdSchema = z.string().regex(/^AROA[A-Z0-9]{17}$/);
const instance = z.strictObject({ target: instanceTarget, stackId: stackArn, roleArn: z.string().min(1), roleId: importRoleIdSchema });
const phases = ['registered', 'placed', 'role-ready', 'baseline-ready', 'ready'] as const;
const receiptSchema = z.strictObject({
  version: z.literal(1), kind: z.literal('imported'), installationId: z.string().min(1), key: importKeySchema,
  accountId: importAccountIdSchema, ouName: importOuNameSchema, ouId: ouIdSchema.optional(), phase: z.enum(phases),
  attempt: attempt.optional(), instance: instance.optional(), baselineStackId: stackArn.optional(), assignmentStackId: stackArn.optional(),
}).refine((r) => r.phase === 'registered' || !!r.ouId, 'placed import needs an OU ID')
  .refine((r) => phases.indexOf(r.phase) < 2 || !!r.instance && !!r.attempt, 'import role needs native instance proof')
  .refine((r) => phases.indexOf(r.phase) < 3 || !!r.baselineStackId, 'baseline needs native stack proof');
export type ImportReceipt = z.infer<typeof receiptSchema>;
export type ImportInstanceTarget = z.infer<typeof instanceTarget>;
export type ImportAttempt = z.infer<typeof attempt>;
export type ImportInstanceProof = z.infer<typeof instance>;

export function importOuStackName(key: string): string { return `OrgForgeImportOu-${importKeySchema.parse(key)}`; }

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
}

export function renderImportOuTemplate(rootId: string, receipt: ImportReceipt): CfnTemplate {
  const record = receiptSchema.parse(JSON.parse(JSON.stringify(receipt)));
  return { Metadata: { OrgForgeImport: record }, Resources: { ImportedOu: {
    Type: 'AWS::Organizations::OrganizationalUnit', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { Name: record.ouName, ParentId: importRootIdSchema.parse(rootId), Tags: [
      { Key: IMPORT_INSTALLATION_TAG, Value: record.installationId },
      { Key: 'org-forge:import-revision', Value: createHash('sha256').update(canonical(record)).digest('hex') },
    ] },
  } }, Outputs: { ImportOuId: { Value: { Ref: 'ImportedOu' } } } };
}

export function parseImportReceipt(stack: OwnedStackSnapshot, binding: ImportBinding, expectedRoot?: string): ImportReceipt {
  const r = receiptSchema.parse(stack.template.Metadata?.OrgForgeImport);
  const name = importOuStackName(r.key);
  const root = importRootIdSchema.parse(stack.template.Resources.ImportedOu?.Properties?.ParentId);
  const ouId = ouIdSchema.parse(stack.physicalIds.ImportedOu);
  if (stack.stackName !== name || !stackArn.safeParse(stack.stackId).success ||
      !stack.stackId.startsWith(`arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${name}/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.status) ||
      r.installationId !== binding.installationId || stack.tags[IMPORT_INSTALLATION_TAG] !== binding.installationId ||
      stack.tags['org-forge:installation'] !== undefined || stack.outputs.ImportOuId !== ouId ||
      !ouId.startsWith(`ou-${root.slice(2)}-`) || (r.ouId !== undefined && r.ouId !== ouId) ||
      (expectedRoot !== undefined && root !== expectedRoot) || !isDeepStrictEqual(stack.template, renderImportOuTemplate(root, r))) {
    throw new Error('import OU receipt does not match its native ownership or placement');
  }
  for (const proof of [r.attempt, r.instance]) {
    if (proof && (proof.target.ouId !== ouId || proof.target.accountId !== r.accountId || proof.target.region !== binding.homeRegion)) {
      throw new Error('import receipt contains a different instance target');
    }
  }
  if (r.instance && !isDeepStrictEqual(r.instance.target, r.attempt?.target)) throw new Error('instance proof has no matching attempt');
  return { ...r, ouId };
}

export function assertReceiptTransition(old: ImportReceipt, next: ImportReceipt): void {
  if (old.key !== next.key || old.accountId !== next.accountId || old.installationId !== next.installationId || old.ouName !== next.ouName ||
      (old.ouId && old.ouId !== next.ouId) || phases.indexOf(next.phase) < phases.indexOf(old.phase) ||
      (old.instance && (!isDeepStrictEqual(old.instance, next.instance) || !isDeepStrictEqual(old.attempt, next.attempt))) ||
      (old.baselineStackId && old.baselineStackId !== next.baselineStackId) ||
      (old.assignmentStackId && old.assignmentStackId !== next.assignmentStackId)) {
    throw new Error('cannot change established import ownership or regress its checkpoint');
  }
}
