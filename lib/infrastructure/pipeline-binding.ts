import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';

const schema = z.object({ version: z.literal(1), installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/),
  managementAccountId: z.string().regex(/^\d{12}$/), orgInfraAccountId: z.string().regex(/^\d{12}$/),
  homeRegion: z.string().refine((r) => SUPPORTED_REGIONS.has(r)), repositoryName: z.literal('organization'),
  importControl: z.literal('automatic-v1').optional(),
}).strict().superRefine((b, ctx) => {
  if (!b.installationId.startsWith(`org-forge:${b.managementAccountId}:`) || b.managementAccountId === b.orgInfraAccountId) ctx.addIssue({ code: 'custom', message: 'installation/account binding mismatch' });
});
export type OrganizationPipelineBinding = z.infer<typeof schema>;
export function parsePipelineBinding(input: unknown): OrganizationPipelineBinding {
  try { return schema.parse(typeof input === 'string' ? JSON.parse(input) : input); }
  catch { throw new Error('valid organization pipeline binding is required (installation, concrete accounts, home region and organization repository)'); }
}

export function pipelineEnvironment(binding: OrganizationPipelineBinding, env?: { account?: string; region?: string }) {
  if (env?.account !== undefined && env.account !== binding.orgInfraAccountId || env?.region !== undefined && env.region !== binding.homeRegion) throw new Error('pipeline/source environment disagrees with bound account/region');
  return { account: binding.orgInfraAccountId, region: binding.homeRegion };
}
