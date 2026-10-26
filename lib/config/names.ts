import { createHash } from 'node:crypto';

const pascal = (text: string) => text.split(/[^A-Za-z0-9]+/).filter(Boolean).map((s) => s[0].toUpperCase() + s.slice(1)).join('');

/** Hash original, delimited parts before normalization or truncation. */
export function boundedName(prefix: string, parts: readonly string[], maxLength: number, style: 'iam' | 's3' | 'logical' | 'stage' | 'ecr'): string {
  const digest = createHash('sha256').update(JSON.stringify([prefix, ...parts])).digest('hex').slice(0, 12);
  const compact = style === 'logical' || style === 'iam';
  const suffix = `${compact ? '' : '-'}${digest}`;
  if (!Number.isInteger(maxLength) || maxLength <= suffix.length) throw new Error('bounded name needs room for a readable prefix and digest');
  let readable = compact ? [prefix, ...parts].map(pascal).join('')
    : [prefix, ...parts].join(style === 'ecr' ? '/' : '-').toLowerCase().replace(style === 'ecr' ? /[^a-z0-9/]+/g : /[^a-z0-9]+/g, '-');
  readable = readable.replace(/^[^A-Za-z]+/, '').slice(0, maxLength - suffix.length).replace(/[-/]+$/, '');
  if (!readable) throw new Error('bounded name requires a letter-led readable identity');
  return `${readable}${suffix}`;
}

export const projectStackName = (key: string) => boundedName('OrgForgeProject', [key, 'Stack'], 128, 'logical');
export const projectPipelineStackName = (key: string) => boundedName('OrgForgeProjectPipeline', [key], 128, 'logical');
export const projectPipelineRoleName = (key: string) => boundedName('OrgForgeProjectPipelineRole', [key], 64, 'iam');
export const projectBuildRoleName = (key: string, env: string, region: string) => boundedName('OrgForgeProjectBuildRole', [key, env, region], 64, 'iam');
export const appGitReadRoleName = (key: string) => boundedName('AppGitReadRole', [key], 64, 'iam');
export const projectArtifactBucketName = (org: string, key: string) => boundedName('org-forge-artifacts', [org, key], 63, 's3');
export const organizationArtifactBucketName = (org: string) => boundedName('org-forge-artifacts', [org], 63, 's3');
export const projectEcrRepositoryName = (key: string) => boundedName('org-forge', [key], 256, 'ecr');
// Stage-style names normalize this prefix to lowercase; IAM resources must use
// the identical case-sensitive prefix, without widening to arbitrary budgets.
export const MONTHLY_BUDGET_PREFIX = 'OrgForgeMonthly';
export const MONTHLY_BUDGET_RESOURCE_PATTERN = `${MONTHLY_BUDGET_PREFIX.toLowerCase()}-*`;
