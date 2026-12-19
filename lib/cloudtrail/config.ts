import { z } from 'zod';

const migrationHint = 'Add audit.cloudTrail to config/organization.config.ts: { enabled: true, retentionDays: 180 } or { enabled: false }';
const retentionDays = z.number({
  error: (issue) => issue.input === undefined
    ? 'Set audit.cloudTrail.retentionDays to a positive integer (for example, 180) when enabled'
    : undefined,
}).int().positive();

export const cloudTrailConfigSchema = z.discriminatedUnion('enabled', [
  z.strictObject({ enabled: z.literal(true), retentionDays }),
  z.strictObject({ enabled: z.literal(false), retentionDays: retentionDays.optional() }),
], {
  error: (issue) => {
    if (issue.input === undefined) return migrationHint;
    if (issue.code === 'invalid_union') return 'Set audit.cloudTrail.enabled to true or false';
  },
});

export type CloudTrailConfig = z.infer<typeof cloudTrailConfigSchema>;

export const auditConfigSchema = z.strictObject({ cloudTrail: cloudTrailConfigSchema }, {
  error: (issue) => issue.input === undefined ? migrationHint : undefined,
});
