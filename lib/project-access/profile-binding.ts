import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { aliasPattern, isDeliveryBranch, isProjectKey } from './model.cjs';

const region = z.string().refine((value) => SUPPORTED_REGIONS.has(value));
const key = z.string().refine(isProjectKey);
const accountId = z.string().regex(/^\d{12}$/);
const portal = z.string().regex(/^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.awsapps\.com\/start\/?$/);

export const projectProfileCoordinates = z.strictObject({
  version: z.literal(1), revision: z.string().regex(/^[a-f0-9]{40}$/), key, alias: z.string().regex(aliasPattern), ssoRegion: region,
  repository: z.strictObject({ name: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/), deliveryBranch: z.string().refine(isDeliveryBranch), accountId, region }).nullable(),
  environments: z.array(z.strictObject({ key, accountId, region })),
});
export type ProjectProfileCoordinates = z.infer<typeof projectProfileCoordinates>;
const schema = projectProfileCoordinates.extend({ ssoStartUrl: portal }).superRefine((binding, ctx) => {
  const ids = binding.environments.map((env) => env.accountId);
  if (binding.repository) ids.push(binding.repository.accountId);
  if (new Set(ids).size !== ids.length || new Set(binding.environments.map((env) => env.key)).size !== binding.environments.length) {
    ctx.addIssue({ code: 'custom', message: 'duplicate project profile binding coordinates' });
  }
});

export type ProjectProfileBindingV1 = z.infer<typeof schema>;
export function parseProjectProfileBinding(input: unknown, project: string): ProjectProfileBindingV1 {
  const binding = schema.safeParse(input);
  if (!binding.success) throw new Error('invalid project profile binding: expected approved v1 project coordinates and an AWS access portal start URL');
  if (binding.data.key !== project) throw new Error('profile binding does not match the requested project key');
  return binding.data;
}
