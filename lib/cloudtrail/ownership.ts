import { z } from 'zod';
import { CLOUDTRAIL_ARCHIVE_STACK, CLOUDTRAIL_STACK } from './names.js';

export const cloudTrailStackNames = { archive: CLOUDTRAIL_ARCHIVE_STACK, trail: CLOUDTRAIL_STACK } as const;
export type CloudTrailStackKind = keyof typeof cloudTrailStackNames;

export const cloudTrailAccountId = z.string().regex(/^\d{12}$/);
export const cloudTrailRegion = z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-[1-9]\d*$/);
export const cloudTrailRevision = z.string().regex(/^[a-f0-9]{40}$/);
const checkpoint = {
  accountId: cloudTrailAccountId,
  region: cloudTrailRegion,
  stackId: z.string(),
  createChangeSetId: z.string(),
  revision: cloudTrailRevision,
  templateFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  lastApplyStartedAt: z.iso.datetime(),
};
const receiptSchema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('pending'), ...checkpoint }),
  z.strictObject({ state: z.literal('owned'), ...checkpoint, physicalId: z.string().min(1) }),
]);

/** Match the whole ARN, including a single native ID segment (not a name prefix). */
export function cloudFormationStackPartition(stackId: string, target: { accountId: string; region: string; stackName: string }): string | undefined {
  const arn = /^arn:(aws(?:-[a-z0-9]+)*):cloudformation:([^:]+):(\d{12}):stack\/([A-Za-z0-9-]+)\/[A-Za-z0-9-]+$/.exec(stackId);
  return arn?.[2] === target.region && arn[3] === target.accountId && arn[4] === target.stackName ? arn[1] : undefined;
}

export function cloudFormationChangeSetName(changeSetId: string, target: { accountId: string; region: string; partition: string }): string | undefined {
  const arn = /^arn:(aws(?:-[a-z0-9]+)*):cloudformation:([^:]+):(\d{12}):changeSet\/([A-Za-z][A-Za-z0-9-]*)\/[A-Za-z0-9-]+$/.exec(changeSetId);
  return arn?.[1] === target.partition && arn[2] === target.region && arn[3] === target.accountId ? arn[4] : undefined;
}

export const cloudTrailOwnershipSchema = z.strictObject({ archive: receiptSchema.optional(), trail: receiptSchema.optional() })
  .superRefine((state, ctx) => {
    for (const kind of ['archive', 'trail'] as const) {
      const receipt = state[kind];
      if (!receipt) continue;
      const partition = cloudFormationStackPartition(receipt.stackId, { ...receipt, stackName: cloudTrailStackNames[kind] });
      if (!partition || !cloudFormationChangeSetName(receipt.createChangeSetId, { ...receipt, partition })) {
        ctx.addIssue({ code: 'custom', path: [kind], message: 'CloudTrail receipt needs exact native stack and CREATE change-set ARNs' });
      }
    }
  });

/** An owned receipt retains the original CREATE approval, fingerprint, and activation time. */
export type CloudTrailResourceReceipt = z.infer<typeof receiptSchema>;
export type CloudTrailOwnershipState = z.infer<typeof cloudTrailOwnershipSchema>;
