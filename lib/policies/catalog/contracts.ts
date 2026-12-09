import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../../config/supported-regions.js';

export type ScpScope = 'root' | 'project';
export const legacyScpNames = ['deny-gpu-instances', 'deny-unencrypted-s3-uploads'] as const;
export type LegacyScpName = typeof legacyScpNames[number];
export const regionScpId = 'region.restrict-requested-regions';
const fixed = z.enum([...legacyScpNames, 'identity.deny-iam-user-create']);
const region = z.strictObject({ id: z.literal(regionScpId),
  allowedRegions: z.array(z.string().refine((r) => SUPPORTED_REGIONS.has(r), 'unsupported AWS Region')).min(1)
    .refine((rs) => new Set(rs).size === rs.length, 'duplicate allowed Region'),
});
const entry = z.union([fixed, region]);
export type ScpSelection = z.infer<typeof entry>;
export type ScpControlId = z.infer<typeof fixed> | typeof regionScpId;
export function scpSelectionId(selection: ScpSelection): ScpControlId { return typeof selection === 'string' ? selection : selection.id; }
export const scpScopes: Readonly<Record<ScpControlId, readonly ScpScope[]>> = {
  'deny-gpu-instances': ['root', 'project'], 'deny-unencrypted-s3-uploads': ['root', 'project'],
  'identity.deny-iam-user-create': ['root', 'project'], [regionScpId]: ['root', 'project'],
};
export function scpListSchema(scope: ScpScope) {
  return z.array(entry, { error: 'Specify scps explicitly; use scps: [] to select none' }).superRefine((items, ctx) => {
    const seen = new Set<ScpControlId>();
    items.forEach((item, index) => {
      const id = scpSelectionId(item);
      if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [index], message: `duplicate SCP selection: ${id}` });
      if (!scpScopes[id].includes(scope)) ctx.addIssue({ code: 'custom', path: [index], message: `SCP ${id} does not support ${scope} scope` });
      seen.add(id);
    });
  });
}
export const scpSecuritySchema = z.strictObject({ scpGuardrails: z.boolean(), requireReviewForSCPChanges: z.boolean(),
  costProfile: z.enum(['minimal']), scps: scpListSchema('root') });
export function checkScpGuardrails(config: { security: { scpGuardrails: boolean; scps: readonly ScpSelection[] };
  projects: readonly { scps: readonly ScpSelection[] }[] }, ctx: z.RefinementCtx): void {
  if (!config.security.scpGuardrails && (config.security.scps.length || config.projects.some((p) => p.scps.length))) {
    ctx.addIssue({ code: 'custom', path: ['security', 'scpGuardrails'], message: 'scpGuardrails must be true when scps are selected' });
  }
}
