import { z } from 'zod';

export const CLOUDTRAIL_ARCHIVE_STACK = 'OrgForgeCloudTrailArchiveStack';
export const CLOUDTRAIL_STACK = 'OrgForgeCloudTrailStack';
const trailName = 'OrgForgeOrganizationTrail';

const accountId = z.string().regex(/^\d{12}$/);
const region = z.string().regex(/^[a-z]{2}(?:-[a-z]+)+-[1-9]\d*$/);
const targetSchema = z.object({
  partition: z.string().regex(/^aws(?:-[a-z0-9]+)*$/),
  organizationId: z.string().regex(/^o-[a-z0-9]{10,32}$/),
  managementAccountId: accountId,
  orgInfraAccountId: accountId,
  homeRegion: region,
  identityCenterRegion: region.optional(),
}).refine((target) => target.managementAccountId !== target.orgInfraAccountId, {
  path: ['orgInfraAccountId'], message: 'The archive must be in a separate org-infra account',
});

/** Native callers must verify these coordinates; the renderers only validate their shape. */
export type CloudTrailTarget = z.infer<typeof targetSchema>;

export function cloudTrailNames(target: CloudTrailTarget) {
  const { partition, organizationId, managementAccountId, orgInfraAccountId, homeRegion } = targetSchema.parse(target);
  const bucket = `org-forge-cloudtrail-${orgInfraAccountId}-${homeRegion}`;
  if (bucket.length > 63) throw new Error('CloudTrail homeRegion produces an S3 bucket name exceeding 63 characters');
  return {
    archiveStack: CLOUDTRAIL_ARCHIVE_STACK,
    trailStack: CLOUDTRAIL_STACK,
    bucket,
    trailName,
    trailArn: `arn:${partition}:cloudtrail:${homeRegion}:${managementAccountId}:trail/${trailName}`,
    deliveryPrefix: `AWSLogs/${organizationId}/`,
  };
}
