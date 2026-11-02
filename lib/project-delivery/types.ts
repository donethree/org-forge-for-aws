import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';

const region = z.string().refine((r) => SUPPORTED_REGIONS.has(r), 'unsupported delivery region');
const regions = z.array(region).min(1).refine((rs) => JSON.stringify(rs) === JSON.stringify([...new Set(rs)].sort()), 'delivery regions must be sorted and unique');
const roleArn = z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_-]{1,64}$/);
const accountId = z.string().regex(/^\d{12}$/);
const slug = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const deliveryToolkitSchema = z.object({
  stackName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/), qualifier: z.string().regex(/^p[a-f0-9]{8}$/),
  deployRoleArn: roleArn, cfnExecutionRoleArn: roleArn, fileRoleArn: roleArn, imageRoleArn: roleArn, lookupRoleArn: roleArn,
  bucketName: z.string().min(3).max(63).regex(/^[a-z0-9][a-z0-9-]+[a-z0-9]$/), imageRepositoryName: z.string().min(2).max(256),
}).strict();
export const projectDeliveryContractSchema = z.object({
  version: z.literal(1), installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/), projectKey: slug,
  state: z.enum(['pending', 'ready', 'inactive']),
  source: z.object({ accountId, homeRegion: region, regions, foundationStackName: z.string().min(1) }).strict(),
  repository: z.object({ name: z.string().min(1).max(100), arn: z.string().min(1), cloneUrl: z.string().url(), branch: z.string().min(1) }).strict(),
  pipeline: z.object({ stackName: z.string().min(1), stackPrefix: z.string().min(1), name: z.string().min(1) }).strict(),
  bootstrap: z.record(region, deliveryToolkitSchema), boundaryArn: z.string().regex(/^arn:aws:iam::\d{12}:policy\/[A-Za-z0-9+=,.@_-]{1,128}$/),
  members: z.record(slug, z.object({ accountId, regions, authorBridgeRoleArn: roleArn.optional(), bootstrap: z.record(region, deliveryToolkitSchema) }).strict()),
}).strict();
export type DeliveryToolkit = z.infer<typeof deliveryToolkitSchema>;
export type ProjectDeliveryContract = z.infer<typeof projectDeliveryContractSchema>;
export interface DeliveryContractTarget { installationId: string; projectKey: string; accountId: string; region: string; stackName: string }
export interface InitializationRequest { reason: 'source-push' | 'foundation-ready'; projectKey: string; commitId?: string }
export interface InitializationResult { status: 'awaiting-source' | 'superseded' | 'installed' | 'already-installed' | 'pipeline-started' | 'inactive'; projectKey: string; commitId?: string }
