import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';

const region = z.string().refine((r) => SUPPORTED_REGIONS.has(r), 'unsupported delivery region');
const regions = z.array(region).min(1).refine((rs) => JSON.stringify(rs) === JSON.stringify([...new Set(rs)].sort()), 'delivery regions must be sorted and unique');
const roleArn = z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_-]{1,64}$/);
const accountId = z.string().regex(/^\d{12}$/);
const slug = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const projectDeliveryContractSchema = z.object({
  version: z.literal(1), installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/), projectKey: slug,
  state: z.enum(['active', 'inactive']),
  source: z.object({ accountId, homeRegion: region, regions, foundationStackName: z.string().min(1) }).strict(),
  repository: z.object({ name: z.string().min(1).max(100), arn: z.string().min(1), cloneUrl: z.string().url(), branch: z.string().min(1) }).strict(),
  members: z.record(slug, z.object({ accountId, regions, authorBridgeRoleArn: roleArn.optional() }).strict()),
}).strict();
export type ProjectDeliveryContract = z.infer<typeof projectDeliveryContractSchema>;
