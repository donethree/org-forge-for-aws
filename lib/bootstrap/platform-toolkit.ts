import type { ToolkitSpec } from './toolkit-template.js';
import type { DeploymentTarget } from '../pipeline/deployment-target.js';

/** Platform-only toolkit; project delivery never uses this administrative surface. */
export function platformToolkitSpec(input: { target: DeploymentTarget; installationId: string; orgInfraAccountId: string }): ToolkitSpec {
  const { target, installationId, orgInfraAccountId } = input;
  if (target.kind !== 'bootstrap' || target.stackName !== 'CDKToolkit' || !/^\d{12}$/.test(orgInfraAccountId)) throw new Error('invalid platform toolkit coordinates');
  return { installationId, accountId: target.accountId, region: target.region, stackName: target.stackName, qualifier: 'hnb659fds', active: true,
    trustedRoleArns: [...new Set([`arn:aws:iam::${target.accountId}:role/OrganizationAccountAccessRole`,
      ...['OrgForgeDeployBuildRole', 'OrgForgePipelineRole', 'OrgForgePipelineSelfMutationRole', 'OrgForgePipelineFilePublisherRole',
        'OrgForgePipelineImagePublisherRole', 'OrgForgePipelineSynthRole'].map((name) => `arn:aws:iam::${orgInfraAccountId}:role/${name}`)])].sort(),
    executionPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'] };
}
