import { isDeepStrictEqual } from 'node:util';
import type { CfnTemplate, OwnedStackSnapshot } from '../inventory/types.js';
import { renderToolkitTemplate, type ToolkitSpec } from './toolkit-template.js';

export interface ToolkitDeploymentDeps {
  allowCreate: boolean;
  read(spec: ToolkitSpec): Promise<OwnedStackSnapshot | null>;
  deploy(spec: ToolkitSpec, template: CfnTemplate): Promise<void>;
}

/** Native ownership and protocol checks precede any toolkit change; no CLI/default-admin fallback. */
export async function ensureToolkit(deps: ToolkitDeploymentDeps, spec: ToolkitSpec): Promise<'created' | 'updated' | 'unchanged'> {
  const desired = renderToolkitTemplate(spec);
  const validate = (native: OwnedStackSnapshot) => {
    const prefix = `arn:aws:cloudformation:${spec.region}:${spec.accountId}:stack/${spec.stackName}/`;
    if (native.stackName !== spec.stackName || !native.stackId.startsWith(prefix) || native.tags['org-forge:installation'] !== spec.installationId ||
        !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(native.status)) throw new Error('toolkit native identity/ownership/status mismatch: inspect CloudFormation before retrying');
    if (!isDeepStrictEqual(native.template.Metadata?.OrgForgeToolkit, desired.Metadata?.OrgForgeToolkit) || native.outputs.BootstrapVersion !== '32' ||
        native.template.Resources.CdkBootstrapVersion?.Properties?.Value !== '32' || native.template.Resources.CdkBootstrapVersion?.Properties?.Name !== `/cdk-bootstrap/${spec.qualifier}/version`) {
      throw new Error('toolkit qualifier/version/provenance mismatch: explicit recovery or reviewed bootstrap migration is required');
    }
    for (const [id, resource] of Object.entries(desired.Resources)) {
      const identity = resource.Type === 'AWS::IAM::Role' ? 'RoleName' : resource.Type === 'AWS::S3::Bucket' ? 'BucketName' : resource.Type === 'AWS::ECR::Repository' ? 'RepositoryName' : undefined;
      if (identity && (native.template.Resources[id]?.Properties?.[identity] !== resource.Properties?.[identity] ||
          native.physicalIds[id] !== resource.Properties?.[identity])) throw new Error('toolkit physical identity contract changed: recovery required');
    }
    if (native.outputs.BucketName !== desired.Resources.StagingBucket.Properties?.BucketName ||
        native.outputs.ImageRepositoryName !== desired.Resources.ContainerAssetsRepository.Properties?.RepositoryName) throw new Error('toolkit bootstrap store outputs disagree with their native physical identities');
  };
  const before = await deps.read(spec);
  if (!before && !deps.allowCreate) throw new Error('missing owned toolkit: recovery required; never recreate a lost native foundation blindly');
  if (before) {
    validate(before);
    if (isDeepStrictEqual(before.template, desired)) return 'unchanged';
  }
  await deps.deploy(spec, desired);
  const after = await deps.read(spec);
  if (!after) throw new Error('toolkit missing after native deployment: inspect CloudFormation before retrying');
  validate(after);
  if (!isDeepStrictEqual(after.template, desired)) throw new Error('toolkit native template differs after deployment: inspect concurrent writers');
  return before ? 'updated' : 'created';
}
