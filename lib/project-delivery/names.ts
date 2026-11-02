import { createHash } from 'node:crypto';
import type { DeliveryToolkit } from './types.js';

/** Delimit and hash raw identities, never normalized/truncated aliases. */
export function deliveryNames(installationId: string, projectKey: string) {
  const token = createHash('sha256').update(JSON.stringify([installationId, projectKey])).digest('hex').slice(0, 12);
  const stackPrefix = `OfP${token}-`;
  const protectedPrefix = `OfD${token}-`;
  const qualifier = `p${token.slice(0, 8)}`;
  return { token, stackPrefix, pipelineStackName: `${stackPrefix}Pipeline`, pipelineName: `${stackPrefix}Delivery`,
    foundationStackName: `${stackPrefix}Foundation`, initializerStackName: `${stackPrefix}Initialize`,
    qualifier, toolkitStackName: `CDKToolkit-${qualifier}`, protectedPrefix,
    boundaryName: `${protectedPrefix}Boundary`, authorRoleName: `${protectedPrefix}Author`,
    initializerRoleName: `${protectedPrefix}Initializer`, executionPolicyName: `${protectedPrefix}SourceExecution`,
    authorBridgeRoleName: `${protectedPrefix}AuthorBridge` };
}

export function deliveryToolkit(installationId: string, projectKey: string, accountId: string, region: string): DeliveryToolkit {
  const { qualifier, toolkitStackName } = deliveryNames(installationId, projectKey);
  const role = (suffix: string) => `arn:aws:iam::${accountId}:role/cdk-${qualifier}-${suffix}-${accountId}-${region}`;
  return { stackName: toolkitStackName, qualifier, deployRoleArn: role('deploy-role'), cfnExecutionRoleArn: role('cfn-exec-role'),
    fileRoleArn: role('file-publishing-role'), imageRoleArn: role('image-publishing-role'), lookupRoleArn: role('lookup-role'),
    bucketName: `cdk-${qualifier}-assets-${accountId}-${region}`, imageRepositoryName: `cdk-${qualifier}-container-assets-${accountId}-${region}` };
}
