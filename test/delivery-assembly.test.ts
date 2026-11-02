import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { validateDeliveryAssembly } from '../lib/project-delivery/assembly.js';
import { deliveryAssemblyFixture, deliveryFixture } from './fixtures/delivery.js';

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'org-forge-delivery-assembly-'));
  const { contract } = deliveryFixture(); const data = deliveryAssemblyFixture(directory, contract);
  return { directory, contract, ...data, validate: () => validateDeliveryAssembly({ assemblyDirectory: directory, contract }), cleanup() { rmSync(directory, { recursive: true }); } };
}

test('selects only main source pipeline and its regional support dependencies, ignoring non-selected application stacks', () => {
  const f = fixture();
  try { expect(f.validate()).toEqual({ stackIds: ['Support', 'Pipeline'], pipelineName: f.contract.pipeline.name }); }
  finally { f.cleanup(); }
});

test('standard cloud assembly may omit stackName when its artifact ID is the physical stack name', () => {
  const f = fixture();
  try {
    f.manifest.artifacts[f.contract.pipeline.stackName] = f.manifest.artifacts.Pipeline;
    delete f.manifest.artifacts.Pipeline; delete f.manifest.artifacts[f.contract.pipeline.stackName].properties.stackName;
    f.save(); expect(f.validate().stackIds).toEqual(['Support', f.contract.pipeline.stackName]);
  } finally { f.cleanup(); }
});

test('documented partition/account/region asset placeholders resolve only to concrete source bootstrap destinations', () => {
  const f = fixture();
  try {
    const arn = f.contract.bootstrap['us-west-2'].fileRoleArn;
    f.assets.files.payload.destinations.source.assumeRoleArn = arn.replace('arn:aws:', 'arn:${AWS::Partition}:').replaceAll('333333333333', '${AWS::AccountId}').replace('us-west-2', '${AWS::Region}');
    f.save(); expect(f.validate().pipelineName).toBe(f.contract.pipeline.name);
  } finally { f.cleanup(); }
});

test('normal CDK role/bucket intrinsics and template publication resolve from the validated selected files', () => {
  const f = fixture();
  try {
    delete f.main.Resources.Runtime.Properties.RoleName; // CFN generates its namespaced physical role name.
    f.main.Resources.Build.Properties.ServiceRole = { 'Fn::GetAtt': ['Runtime', 'Arn'] };
    f.main.Resources.Pipeline.Properties.RoleArn = { 'Fn::GetAtt': ['Runtime', 'Arn'] };
    f.main.Resources.Pipeline.Properties.ArtifactStore.Location = { Ref: 'ArtifactBucket' };
    f.assets.files.template = { source: { path: 'pipeline.template.json', packaging: 'file' }, destinations: { source: {
      region: 'us-west-2', bucketName: f.contract.bootstrap['us-west-2'].bucketName, objectKey: 'pipeline.json', assumeRoleArn: f.contract.bootstrap['us-west-2'].fileRoleArn,
    } } };
    f.manifest.artifacts.Pipeline.properties.stackTemplateAssetObjectUrl = `s3://${f.contract.bootstrap['us-west-2'].bucketName}/pipeline.json`;
    f.save(); expect(f.validate().stackIds).toEqual(['Support', 'Pipeline']);
  } finally { f.cleanup(); }
});

test('a project-owned tagged KMS artifact key resolves its native Arn attribute without guessing a physical key ID', () => {
  const f = fixture();
  try {
    f.main.Resources.ArtifactKey = { Type: 'AWS::KMS::Key', Properties: { Tags: [
      { Key: 'org-forge:installation', Value: f.contract.installationId }, { Key: 'org-forge:project', Value: 'payments' },
    ] } };
    f.main.Resources.Pipeline.Properties.ArtifactStore.EncryptionKey = { Type: 'KMS', Id: { 'Fn::GetAtt': ['ArtifactKey', 'Arn'] } };
    f.save(); expect(f.validate().pipelineName).toBe(f.contract.pipeline.name);
  } finally { f.cleanup(); }
});

function addDocker(f: ReturnType<typeof fixture>) {
  writeFileSync(join(f.directory, 'Dockerfile'), 'FROM scratch\n');
  f.assets.dockerImages = { image: { source: { directory: '.', dockerFile: 'Dockerfile' }, destinations: { source: {
    region: 'us-west-2', repositoryName: f.contract.bootstrap['us-west-2'].imageRepositoryName, imageTag: 'synthetic-image', assumeRoleArn: f.contract.bootstrap['us-west-2'].imageRoleArn,
  } } } };
}

test('ordinary source-only Docker image assets use their protected image publisher and contained context', () => {
  const f = fixture();
  try { addDocker(f); f.save(); expect(f.validate().pipelineName).toBe(f.contract.pipeline.name); }
  finally { f.cleanup(); }
});

test.each(['dockerBuildContexts', 'dockerBuildSecrets', 'dockerBuildSsh', 'dockerOutputs', 'cacheFrom', 'cacheTo'])('Docker %s cannot read/write checkout-external paths or inject privileged publication hooks', (property) => {
  const f = fixture();
  try {
    addDocker(f);
    f.assets.dockerImages.image.source[property] = property === 'cacheFrom' ? [{ type: 'local', params: { src: '../outside' } }] : property === 'cacheTo' ? { type: 'local', params: { dest: '../outside' } } : property === 'dockerBuildContexts' ? { outside: '../outside' }
      : property === 'dockerBuildSecrets' ? { secret: 'src=../outside' } : property === 'dockerOutputs' ? ['type=local,dest=../outside'] : '../agent.sock';
    f.save(); expect(() => f.validate()).toThrow(/asset|Docker|path|hook/i);
  } finally { f.cleanup(); }
});

test.each(['foreign-url', 'unpublished-template', 'different-asset'])('template deployment metadata cannot substitute %s bytes after graph validation', (damage) => {
  const f = fixture();
  try {
    f.manifest.artifacts.Pipeline.properties.stackTemplateAssetObjectUrl = damage === 'foreign-url' ? 'https://attacker.invalid/hidden.json'
      : `s3://${f.contract.bootstrap['us-west-2'].bucketName}/payload.zip`;
    if (damage === 'unpublished-template') f.manifest.artifacts.Pipeline.properties.stackTemplateAssetObjectUrl += '-missing';
    f.save(); expect(() => f.validate()).toThrow(/template|asset|publishing|URL/i);
  } finally { f.cleanup(); }
});

test.each(['member-dependency', 'foreign-region', 'foreign-role', 'extra-pipeline', 'lambda', 'nested', 'boundary', 'foreign-boundary', 'role-name', 'bucket-name', 'repository',
  'branch', 'build-source', 'asset-role', 'asset-bucket', 'asset-escape', 'template-escape', 'template-url', 'asset-executable', 'protected-stack', 'cycle', 'main-region', 'artifact-store', 'lookup-role', 'additional-member-dependency', 'undeclared-role', 'conditional-role'])('selected graph refuses %s before any deployment or assembly executable', (damage) => {
  const f = fixture();
  try {
    if (damage === 'member-dependency') f.manifest.artifacts.Pipeline.dependencies.push('BetaApplication');
    if (damage === 'foreign-region') f.manifest.artifacts.Support.environment = 'aws://333333333333/ap-south-1';
    if (damage === 'foreign-role') f.manifest.artifacts.Pipeline.properties.assumeRoleArn = 'arn:aws:iam::333333333333:role/cdk-hnb659fds-deploy-role-333333333333-us-west-2';
    if (damage === 'extra-pipeline') f.support.Resources.Extra = structuredClone(f.main.Resources.Pipeline);
    if (damage === 'lambda') f.support.Resources.Hidden = { Type: 'AWS::Lambda::Function' };
    if (damage === 'nested') f.support.Resources.Hidden = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://attacker.invalid/hidden.json' } };
    if (damage === 'boundary') delete f.main.Resources.Runtime.Properties.PermissionsBoundary;
    if (damage === 'foreign-boundary') f.main.Resources.Runtime.Properties.PermissionsBoundary = 'arn:aws:iam::333333333333:policy/Foreign';
    if (damage === 'role-name') f.main.Resources.Runtime.Properties.RoleName = 'Administrator';
    if (damage === 'bucket-name') f.main.Resources.ArtifactBucket.Properties.BucketName = 'org-forge-controller';
    if (damage === 'repository') f.main.Resources.Pipeline.Properties.Stages[0].Actions[0].Configuration.RepositoryName = 'other';
    if (damage === 'branch') f.main.Resources.Pipeline.Properties.Stages[0].Actions[0].Configuration.BranchName = 'feature/change';
    if (damage === 'build-source') f.main.Resources.Build.Properties.Source.Type = 'S3';
    if (damage === 'asset-role') f.assets.files.payload.destinations.source.assumeRoleArn = f.contract.members.beta.bootstrap['us-west-2'].fileRoleArn;
    if (damage === 'asset-bucket') f.assets.files.payload.destinations.source.bucketName = 'cdk-hnb659fds-assets-333333333333-us-west-2';
    if (damage === 'asset-escape') f.assets.files.payload.source.path = '../outside.txt';
    if (damage === 'template-escape') f.manifest.artifacts.Pipeline.properties.templateFile = '../outside.json';
    if (damage === 'template-url') f.manifest.artifacts.Pipeline.properties.templateFile = 'https://attacker.invalid/template.json';
    if (damage === 'asset-executable') { delete f.assets.files.payload.source.path; f.assets.files.payload.source.executable = ['touch', join(f.directory, 'must-not-execute')]; }
    if (damage === 'protected-stack') f.manifest.artifacts.Support.properties.stackName = f.contract.source.foundationStackName;
    if (damage === 'cycle') f.manifest.artifacts.Support.dependencies = ['Pipeline'];
    if (damage === 'main-region') {
      f.manifest.artifacts.Pipeline.environment = 'aws://333333333333/eu-west-1';
      f.manifest.artifacts.Pipeline.properties.assumeRoleArn = f.contract.bootstrap['eu-west-1'].deployRoleArn;
      f.manifest.artifacts.Pipeline.properties.cloudFormationExecutionRoleArn = f.contract.bootstrap['eu-west-1'].cfnExecutionRoleArn;
    }
    if (damage === 'artifact-store') f.main.Resources.Pipeline.Properties.ArtifactStore.Location = 'org-forge-controller';
    if (damage === 'lookup-role') f.manifest.artifacts.Pipeline.properties.lookupRole = { arn: 'arn:aws:iam::333333333333:role/cdk-hnb659fds-lookup-role-333333333333-us-west-2' };
    if (damage === 'additional-member-dependency') f.manifest.artifacts.Pipeline.properties.additionalDependencies = ['BetaApplication'];
    if (damage === 'undeclared-role') f.main.Resources.Build.Properties.ServiceRole = `arn:aws:iam::333333333333:role/${f.contract.pipeline.stackPrefix}UnownedUnboundedRole`;
    if (damage === 'conditional-role') { f.main.Conditions = { False: { 'Fn::Equals': ['a', 'b'] } }; f.main.Resources.Runtime.Condition = 'False'; }
    f.save(); expect(() => f.validate()).toThrow(); expect(existsSync(join(f.directory, 'must-not-execute'))).toBe(false);
  } finally { f.cleanup(); }
});

test.each(['template', 'asset', 'metadata'])('selected %s symlink cannot escape the private assembly', (kind) => {
  const f = fixture(); const outside = mkdtempSync(join(tmpdir(), 'org-forge-foreign-assembly-'));
  try {
    const name = kind === 'template' ? 'pipeline.template.json' : kind === 'metadata' ? 'pipeline.metadata.json' : 'asset.payload';
    if (kind === 'metadata') { f.manifest.artifacts.Pipeline.additionalMetadataFile = name; f.save(); }
    writeFileSync(join(outside, name), '{}'); rmSync(join(f.directory, name), { force: true }); symlinkSync(join(outside, name), join(f.directory, name));
    expect(() => f.validate()).toThrow(/path|symlink|assembly|file/i);
  } finally { f.cleanup(); rmSync(outside, { recursive: true }); }
});
