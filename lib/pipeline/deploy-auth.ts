import { fromIni } from '@aws-sdk/credential-providers';

/**
 * CodeBuild has no ~/.aws profiles: an explicit --profile selects ini
 * credentials, otherwise the SDK default chain (CodeBuild role) applies.
 */
export function pipelineCredentials(profile?: string) {
  return profile ? fromIni({ profile }) : undefined;
}

/** Management deployment role ARN (late-bound trust target). */
export function deploymentRoleArn(managementAccountId: string): string {
  return `arn:aws:iam::${managementAccountId}:role/OrgForgeDeploymentRole`;
}
