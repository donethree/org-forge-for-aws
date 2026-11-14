import { expect, test } from 'vitest';
import type { CfnTemplate, OwnedStackSnapshot } from '../lib/inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { verifyNativeContracts } from '../lib/pipeline/readiness-template.js';

const account = '222222222222'; const region = 'us-west-2'; const bucket = 'org-forge-artifacts-example';
const keyArn = `arn:aws:kms:${region}:${account}:key/12345678-1234-1234-1234-123456789012`;
const target: DeploymentTarget = { key: `member/${account}/${region}/OrganizationPipelineStack`, kind: 'member',
  accountId: account, region, stackName: 'OrganizationPipelineStack', purpose: 'pipeline', action: 'deploy', updateOwner: 'cdk-self-mutation' };
const sourceTarget: DeploymentTarget = { ...target, key: `member/${account}/${region}/OrganizationSourceStack`,
  stackName: 'OrganizationSourceStack', purpose: 'source', updateOwner: 'foundation' };
const manifest: DeploymentManifest = { installationId: 'org-forge:111111111111:o-example', identityWork: 'none', targets: [sourceTarget, target] };
const artifact = (Name: string) => ({ Name });
const build = (Name: string, input: string, output?: string) => ({ Name,
  ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' },
  Configuration: { ProjectName: `${Name}Build` }, InputArtifacts: [artifact(input)],
  ...(output ? { OutputArtifacts: [artifact(output)] } : {}) });

function fixture(legacy = false) {
  const template: CfnTemplate = { Resources: {
    Bucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: bucket } },
    PipelineRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'OrgForgePipelineRole' } },
    Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: {
      Name: 'OrgForgeOrganizationPipeline', RoleArn: `arn:aws:iam::${account}:role/OrgForgePipelineRole`,
      PipelineType: 'V2', ExecutionMode: 'QUEUED', ArtifactStore: { Type: 'S3', Location: bucket },
      Stages: [
        { Name: 'Source', Actions: [{ Name: 'Source', ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' },
          Configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: false }, OutputArtifacts: [artifact('SourceOutput')] }] },
        { Name: 'Synth', Actions: [build('Synth', 'SourceOutput', 'SynthOutput')] },
        { Name: 'SelfMutate', Actions: [build('SelfMutate', 'SynthOutput')] },
        { Name: 'Foundation', Actions: [{ Name: 'ApproveFoundation', RunOrder: 1,
          ActionTypeId: { Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' } },
          { ...build('Reconcile', 'SourceOutput'), RunOrder: 2 }] },
      ],
    } },
    ...Object.fromEntries(['Synth', 'SelfMutate', 'Reconcile'].map((name) => [`${name}Build`, { Type: 'AWS::CodeBuild::Project',
      Properties: { Name: `${name}Build`, Source: { Type: 'CODEPIPELINE' }, Artifacts: { Type: 'CODEPIPELINE' } } }])),
  } };
  const native: OwnedStackSnapshot = { stackName: target.stackName,
    stackId: `arn:aws:cloudformation:${region}:${account}:stack/${target.stackName}/fixture`, status: 'UPDATE_COMPLETE', template,
    outputs: {}, tags: { 'org-forge:installation': manifest.installationId }, physicalIds: {
      Bucket: bucket, Pipeline: 'OrgForgeOrganizationPipeline', SynthBuild: 'SynthBuild', SelfMutateBuild: 'SelfMutateBuild', ReconcileBuild: 'ReconcileBuild',
    } };
  const source: OwnedStackSnapshot = { ...native, stackName: sourceTarget.stackName,
    template: { Resources: { Repository: { Type: 'AWS::CodeCommit::Repository', Properties: { RepositoryName: 'organization' } } } } };
  const pipeline = template.Resources.Pipeline.Properties! as any;
  if (legacy) {
    pipeline.ArtifactStore.EncryptionKey = { Type: 'KMS', Id: keyArn };
    template.Resources.Key = { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } };
    template.Resources.Alias = { Type: 'AWS::KMS::Alias', Properties: { AliasName: `alias/${bucket}`, TargetKeyId: { Ref: 'Key' } } };
    native.physicalIds.Key = keyArn.split('/').pop()!;
  }
  return { native, pipeline, verify: () => verifyNativeContracts(target, native, manifest, new Map([[sourceTarget.key, source], [target.key, native]])) };
}

test('native organization readiness accepts default AWS-managed encryption without a key or alias resource', () => {
  expect(() => fixture().verify()).not.toThrow();
});

test('native organization readiness still verifies an existing owned customer key during migration', () => {
  expect(() => fixture(true).verify()).not.toThrow();
});

test.each(['foreign-bucket', 'unowned-bucket', 'cross-account-action'])('default encryption cannot hide %s', (damage) => {
  const f = fixture();
  if (damage === 'foreign-bucket') f.pipeline.ArtifactStore.Location = 'foreign-artifacts';
  if (damage === 'unowned-bucket') delete f.native.template.Resources.Bucket;
  if (damage === 'cross-account-action') f.pipeline.Stages[1].Actions[0].RoleArn = 'arn:aws:iam::999999999999:role/ForeignBuild';
  expect(f.verify).toThrow(/artifact|bucket|account/i);
});

test.each(['alias-not-key', 'foreign-key', 'unowned-key', 'wrong-alias', 'invalid-key-type'])('explicit legacy encryption rejects %s', (damage) => {
  const f = fixture(true);
  if (damage === 'alias-not-key') f.pipeline.ArtifactStore.EncryptionKey.Id = `arn:aws:kms:${region}:${account}:alias/not-a-key`;
  if (damage === 'foreign-key') f.pipeline.ArtifactStore.EncryptionKey.Id = keyArn.replace(account, '999999999999');
  if (damage === 'unowned-key') delete f.native.template.Resources.Key;
  if (damage === 'wrong-alias') f.native.template.Resources.Alias.Properties!.AliasName = 'alias/foreign';
  if (damage === 'invalid-key-type') f.pipeline.ArtifactStore.EncryptionKey.Type = 'AES256';
  expect(f.verify).toThrow(/artifact|key|reference/i);
});
