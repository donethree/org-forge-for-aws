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
const receiptFields = {
  kind: z.literal('imported'), installationId: z.string().min(1), key: importKeySchema,
  accountId: importAccountIdSchema, ouName: importOuNameSchema, ouId: ouIdSchema.optional(), phase: z.enum(phases),
  attempt: attempt.optional(), instance: instance.optional(), baselineStackId: stackArn.optional(), assignmentStackId: stackArn.optional(),
};
const rolePhaseValid = (r: z.infer<z.ZodObject<typeof receiptFields>>) => phases.indexOf(r.phase) < 2 || !!r.instance && !!r.attempt;
const baselinePhaseValid = (r: z.infer<z.ZodObject<typeof receiptFields>>) => phases.indexOf(r.phase) < 3 || !!r.baselineStackId;
const receiptSchema = z.strictObject({ version: z.literal(1), ...receiptFields })
  .refine((r) => r.phase === 'registered' || !!r.ouId, 'placed import needs an OU ID')
  .refine(rolePhaseValid, 'import role needs native instance proof').refine(baselinePhaseValid, 'baseline needs native stack proof');
const placementFields = { rootId: importRootIdSchema, ouId: ouIdSchema, ouName: importOuNameSchema,
  owner: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('external') }), z.strictObject({ kind: z.literal('shared-stack'), stackId: stackArn })]) };
const sharedReceiptSchema = z.strictObject({ version: z.literal(2), ...receiptFields, ...placementFields })
  .refine(rolePhaseValid, 'import role needs native instance proof').refine(baselinePhaseValid, 'baseline needs native stack proof');
export interface SharedPlacement { rootId: string; ouId: string; ouName: string; owner: z.infer<typeof placementFields.owner> }
export type LegacyImportReceipt = z.infer<typeof receiptSchema>;
export type SharedImportReceipt = z.infer<typeof sharedReceiptSchema>;
export type ImportReceipt = LegacyImportReceipt | SharedImportReceipt;
export type ImportInstanceTarget = z.infer<typeof instanceTarget>;
export type ImportAttempt = z.infer<typeof attempt>;
export type ImportInstanceProof = z.infer<typeof instance>;

export function importOuStackName(key: string): string { return `OrgForgeImportOu-${importKeySchema.parse(key)}`; }
export function importSharedReceiptStackName(key: string): string { return `OrgForgeImportAccess-Receipt-${importKeySchema.parse(key)}`; }
export function importSharedOuStackName(installationId: string, rootId: string, ouName: string): string {
  return `OrgForgeImportAccess-SharedOu-${createHash('sha256').update(JSON.stringify([installationId, rootId, ouName])).digest('hex')}`;
}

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

export function parseImportReceipt(stack: OwnedStackSnapshot, binding: ImportBinding, expectedRoot?: string): LegacyImportReceipt {
  const r = receiptSchema.parse(stack.template.Metadata?.OrgForgeImport);
  const name = importOuStackName(r.key);
  const root = importRootIdSchema.parse(stack.template.Resources.ImportedOu?.Properties?.ParentId);
  const ouId = ouIdSchema.parse(stack.physicalIds.ImportedOu);
  if (!isNativeImportStack(stack, binding, name) || r.installationId !== binding.installationId || stack.outputs.ImportOuId !== ouId ||
      !ouId.startsWith(`ou-${root.slice(2)}-`) || (r.ouId !== undefined && r.ouId !== ouId) ||
      (expectedRoot !== undefined && root !== expectedRoot) || !isDeepStrictEqual(stack.template, renderImportOuTemplate(root, r))) {
    throw new Error('import OU receipt does not match its native ownership or placement');
  }
  assertInstancePlacement(r, ouId, binding);
  return { ...r, ouId };
}

function isImportStackArn(id: string, binding: ImportBinding, name: string): boolean {
  return stackArn.safeParse(id).success && id.startsWith(`arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${name}/`);
}

function isNativeImportStack(stack: OwnedStackSnapshot, binding: ImportBinding, name: string): boolean {
  return stack.stackName === name && isImportStackArn(stack.stackId, binding, name) &&
    ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.status) &&
    stack.tags[IMPORT_INSTALLATION_TAG] === binding.installationId && stack.tags['org-forge:installation'] === undefined;
}

function assertInstancePlacement(r: ImportReceipt, ouId: string, binding: ImportBinding): void {
  for (const proof of [r.attempt, r.instance]) {
    if (proof && (proof.target.ouId !== ouId || proof.target.accountId !== r.accountId || proof.target.region !== binding.homeRegion)) {
      throw new Error('import receipt contains a different instance target');
    }
  }
  if (r.instance && !isDeepStrictEqual(r.instance.target, r.attempt?.target)) throw new Error('instance proof has no matching attempt');
}

export function renderSharedImportReceipt(receipt: SharedImportReceipt): CfnTemplate {
  const record = sharedReceiptSchema.parse(JSON.parse(JSON.stringify(receipt)));
  // A new logical resource forces a native update for every checkpoint. No signal is ever sent or read.
  const marker = `ImportCheckpoint${createHash('sha256').update(canonical(record)).digest('hex')}`;
  return { Metadata: { OrgForgeImport: record }, Resources: { [marker]: { Type: 'AWS::CloudFormation::WaitConditionHandle' } },
    Outputs: { ImportOuId: { Value: record.ouId } } };
}

export function parseSharedImportReceipt(stack: OwnedStackSnapshot, binding: ImportBinding, expectedRoot: string): SharedImportReceipt {
  const receipt = sharedReceiptSchema.parse(stack.template.Metadata?.OrgForgeImport);
  const template = renderSharedImportReceipt(receipt);
  const [marker] = Object.keys(template.Resources);
  if (!isNativeImportStack(stack, binding, importSharedReceiptStackName(receipt.key)) || receipt.installationId !== binding.installationId ||
      stack.tags['org-forge:import-key'] !== receipt.key || stack.tags['org-forge:import-account'] !== receipt.accountId ||
      receipt.rootId !== expectedRoot || !receipt.ouId.startsWith(`ou-${expectedRoot.slice(2)}-`) || stack.outputs.ImportOuId !== receipt.ouId ||
      !Object.hasOwn(stack.physicalIds, marker) || !stack.physicalIds[marker] || !isDeepStrictEqual(stack.template, template) ||
      (receipt.owner.kind === 'shared-stack' && !isImportStackArn(receipt.owner.stackId, binding, importSharedOuStackName(binding.installationId, expectedRoot, receipt.ouName)))) {
    throw new Error('shared import receipt does not match its native ownership or placement');
  }
  assertInstancePlacement(receipt, receipt.ouId, binding);
  return receipt;
}

export function renderSharedImportOu(binding: ImportBinding, rootId: string, ouName: string): CfnTemplate {
  return { Metadata: { OrgForgeSharedImportOu: { version: 1, installationId: binding.installationId } }, Resources: { ImportedOu: {
    Type: 'AWS::Organizations::OrganizationalUnit', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { Name: importOuNameSchema.parse(ouName), ParentId: importRootIdSchema.parse(rootId),
      Tags: [{ Key: IMPORT_INSTALLATION_TAG, Value: binding.installationId }] },
  } }, Outputs: { ImportOuId: { Value: { Ref: 'ImportedOu' } } } };
}

export function parseSharedImportOu(stack: OwnedStackSnapshot, binding: ImportBinding, rootId: string, ouName: string): SharedPlacement {
  const ouId = ouIdSchema.parse(stack.physicalIds.ImportedOu);
  if (!isNativeImportStack(stack, binding, importSharedOuStackName(binding.installationId, rootId, ouName)) ||
      !ouId.startsWith(`ou-${rootId.slice(2)}-`) || stack.outputs.ImportOuId !== ouId ||
      !isDeepStrictEqual(stack.template, renderSharedImportOu(binding, rootId, ouName))) throw new Error('unverified native shared import OU');
  return { rootId, ouId, ouName, owner: { kind: 'shared-stack', stackId: stack.stackId } };
}

export function assertReceiptTransition(old: ImportReceipt, next: ImportReceipt): void {
  if (old.version !== next.version || old.key !== next.key || old.accountId !== next.accountId || old.installationId !== next.installationId || old.ouName !== next.ouName ||
      (old.version === 2 && next.version === 2 && (old.rootId !== next.rootId || !isDeepStrictEqual(old.owner, next.owner))) ||
      (old.ouId && old.ouId !== next.ouId) || phases.indexOf(next.phase) < phases.indexOf(old.phase) ||
      (old.instance && (!isDeepStrictEqual(old.instance, next.instance) || !isDeepStrictEqual(old.attempt, next.attempt))) ||
      (old.baselineStackId && old.baselineStackId !== next.baselineStackId) ||
      (old.assignmentStackId && old.assignmentStackId !== next.assignmentStackId)) {
    throw new Error('cannot change established import ownership or regress its checkpoint');
  }
}
