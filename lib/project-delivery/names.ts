import { createHash } from 'node:crypto';

/** Delimit and hash raw identities, never normalized/truncated aliases. */
export function deliveryNames(installationId: string, projectKey: string) {
  const token = createHash('sha256').update(JSON.stringify([installationId, projectKey])).digest('hex').slice(0, 12);
  const stackPrefix = `OfP${token}-`;
  const protectedPrefix = `OfD${token}-`;
  return { token, stackPrefix, protectedPrefix, foundationStackName: `${stackPrefix}Foundation`,
    authorRoleName: `${protectedPrefix}Author`, authorBridgeRoleName: `${protectedPrefix}AuthorBridge`,
    sourceDeploymentRoleName: `${protectedPrefix}SourceDeploy` };
}
