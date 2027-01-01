import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { aliasPattern, isProjectKey } from './model.cjs';

const region = z.string().refine((value) => SUPPORTED_REGIONS.has(value));
const key = z.string().refine(isProjectKey);
const accountId = z.string().regex(/^\d{12}$/);

export const projectProfileCoordinates = z.strictObject({
  version: z.literal(1), revision: z.string().regex(/^[a-f0-9]{40}$/), key, alias: z.string().regex(aliasPattern), ssoRegion: region,
  environments: z.array(z.strictObject({ key, accountId, region })),
});
export type ProjectProfileCoordinates = z.infer<typeof projectProfileCoordinates>;
