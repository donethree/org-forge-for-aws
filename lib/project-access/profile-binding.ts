import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { aliasPattern, isDeliveryBranch, isProjectKey } from './model.cjs';

const region = z.string().refine((value) => SUPPORTED_REGIONS.has(value));
const key = z.string().refine(isProjectKey);
const accountId = z.string().regex(/^\d{12}$/);

export const projectProfileCoordinates = z.strictObject({
  version: z.literal(1), revision: z.string().regex(/^[a-f0-9]{40}$/), key, alias: z.string().regex(aliasPattern), ssoRegion: region,
  repository: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), deliveryBranch: z.string().refine(isDeliveryBranch), accountId, region }).nullable(),
  environments: z.array(z.strictObject({ key, accountId, region })),
});
export type ProjectProfileCoordinates = z.infer<typeof projectProfileCoordinates>;
