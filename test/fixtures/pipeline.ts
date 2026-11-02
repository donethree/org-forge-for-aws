import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../../lib/infrastructure/organization-pipeline-stack.js';

export const pipelineBinding = { version: 1 as const, installationId: 'org-forge:111111111111:o-example', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', repositoryName: 'organization' as const };

export function organizationPipelineFixture() {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrganizationPipelineStack(app, 'OrganizationPipelineStack', { binding: pipelineBinding,
    organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org') });
  return { app, stack, template: Template.fromStack(stack) };
}
