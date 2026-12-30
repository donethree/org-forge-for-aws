import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import type { PortalDataBinding } from './contracts.js';

const accountIdPattern = /^\d{12}$/;
const accountId = z.string().regex(accountIdPattern);
const key = z.string().max(40).regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const organizationPipelineName = 'OrgForgeOrganizationPipeline';
export const organizationPipelineArn = (region: string, account: string) => `arn:aws:codepipeline:${region}:${account}:${organizationPipelineName}`;

/** Reject all project grants until durable registration and trust readback are implemented. */
export function validatePortalPipelineProjection(data: PortalDataBinding): { localProjectArns: string[]; crossAccountRoleArns: string[] } {
  const { orgInfraAccountId, managementAccountId, homeRegion, organizationPipelineArn: pipelineArn } = data;
  if (!accountIdPattern.test(orgInfraAccountId) || !accountIdPattern.test(managementAccountId) || managementAccountId === orgInfraAccountId ||
      !SUPPORTED_REGIONS.has(homeRegion) || pipelineArn !== organizationPipelineArn(homeRegion, orgInfraAccountId)) {
    throw new Error('organization pipeline scope does not match the verified installation');
  }
  const projects = new Set(data.projects.map(({ key }) => key));
  if (projects.size !== data.projects.length) throw new Error('duplicate portal project scope');
  const seen = new Set([pipelineArn]);
  for (const { arn } of data.projectPipelines) {
    if (seen.has(arn)) throw new Error('overlapping portal pipeline scope');
    seen.add(arn);
  }
  if (data.projectPipelines.length) throw new Error('portal project pipeline registration proof is unavailable');
  return { localProjectArns: [], crossAccountRoleArns: [] };
}

/** This validates a closed artifact's shape and scope, never provenance or live ownership. */
export const closedPortalBindingDataSchema = z.strictObject({
  version: z.literal(1), managementAccountId: accountId, orgInfraAccountId: accountId, homeRegion: z.string(),
  organizationPipelineArn: z.string(), projectPipelines: z.tuple([]),
  projects: z.array(z.strictObject({ key, name: key, environments: z.array(z.strictObject({ key, accountId })) })),
}).refine((data) => {
  try { validatePortalPipelineProjection(data); } catch { return false; }
  const accounts = new Set([data.managementAccountId, data.orgInfraAccountId]);
  for (const project of data.projects) {
    if (project.name !== project.key) return false;
    const keys = new Set<string>();
    for (const env of project.environments) {
      if (keys.has(env.key) || accounts.has(env.accountId)) return false;
      accounts.add(env.accountId);
      keys.add(env.key);
    }
  }
  return true;
});
