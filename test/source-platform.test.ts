import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { SourcePlatformStack } from '../lib/project-delivery/source-platform-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { effectiveAllow } from './fixtures/authorization.js';
import { projectBoundaryStatements, sourceProjectStatements } from '../lib/project-delivery/permissions.js';

test('source platform owns a retained private encrypted controller store, not a delivery pipeline or state database', () => {
  const stack = new SourcePlatformStack(new App(), 'OrgForgeSourcePlatformStack', { installationId: 'org-forge:111111111111:o-example', env: { account: '333333333333', region: 'us-west-2' } });
  const t = Template.fromStack(stack);
  t.resourceCountIs('AWS::S3::Bucket', 1); t.resourceCountIs('AWS::KMS::Key', 1);
  for (const type of ['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::DynamoDB::Table', 'AWS::ECR::Repository']) t.resourceCountIs(type, 0);
  const bucket: any = Object.values(t.findResources('AWS::S3::Bucket'))[0];
  expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({ BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
  expect(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm).toBe('aws:kms');
  expect(bucket.DeletionPolicy).toBe('Retain');
  expect(Object.values(t.findResources('AWS::KMS::Key'))[0].DeletionPolicy).toBe('Retain');
  const { contract: c } = deliveryFixture(); const boundary = projectBoundaryStatements(c, true).map((s) => s.toStatementJson());
  const ctx = { 'aws:RequestedRegion': 'us-west-2' };
  for (const actor of ['author', 'initializer', 'runtime', 'cfn-execution'] as const) {
    const grants = sourceProjectStatements(c, actor).map((s) => s.toStatementJson());
    expect(effectiveAllow(grants, actor === 'author' ? undefined : boundary, 's3:PutBucketPolicy', `arn:aws:s3:::${bucket.Properties.BucketName}`, ctx)).toBe(false);
    expect(effectiveAllow(grants, actor === 'author' ? undefined : boundary, 's3:GetObject', `arn:aws:s3:::${bucket.Properties.BucketName}/controller.zip`, ctx)).toBe(false);
  }
});

test('controller store refuses undiscovered or management environment coordinates', () => {
  for (const env of [{}, { account: '111111111111', region: 'us-west-2' }]) expect(() => new SourcePlatformStack(new App(), 'Platform', { installationId: 'org-forge:111111111111:o-example', env })).toThrow(/environment|account|region/i);
});
