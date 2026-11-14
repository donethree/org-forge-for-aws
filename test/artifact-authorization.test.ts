import { App } from 'aws-cdk-lib';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { pipelineBinding } from './fixtures/pipeline.js';

test('same-account organization artifacts need no customer key, alias or customer-key grants', () => {
  const app = new App({ autoSynth: false, context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrganizationPipelineStack(app, 'OrganizationPipelineStack', { binding: pipelineBinding,
    organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org') });
  const resources = stack.node.findAll();
  expect(resources.filter((r) => r instanceof kms.CfnKey || r instanceof kms.CfnAlias).map((r) => r.node.path)).toEqual([]);
  const buckets = resources.filter((r): r is s3.CfnBucket => r instanceof s3.CfnBucket);
  expect(buckets).toHaveLength(1);
  expect(buckets[0].cfnOptions.deletionPolicy).toBe('Retain');
  expect(stack.resolve(buckets[0].bucketEncryption)).toEqual({ serverSideEncryptionConfiguration: [
    { serverSideEncryptionByDefault: { sseAlgorithm: 'AES256' } },
  ] });
  const pipeline = resources.find((r): r is codepipeline.CfnPipeline => r instanceof codepipeline.CfnPipeline)!;
  expect(pipeline.cfnOptions.deletionPolicy).toBe('Retain');
  expect(stack.resolve(pipeline.artifactStore)).toMatchObject({ type: 'S3' });
  expect(stack.resolve(pipeline.artifactStore).encryptionKey).toBeUndefined();
  const statements = resources.filter((r): r is iam.CfnPolicy => r instanceof iam.CfnPolicy)
    .flatMap((r) => stack.resolve(r.policyDocument).Statement);
  expect(statements.filter((s: any) => s.Effect === 'Allow' && [s.Action].flat().some((a: string) => a.startsWith('kms:')))).toEqual([]);
});
