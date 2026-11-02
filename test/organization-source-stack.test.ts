import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationSourceStack } from '../lib/infrastructure/organization-source-stack.js';
import { pipelineBinding } from './fixtures/pipeline.js';

test('organization repository is retained in org-infra without source-forwarding or artifact-read identities', () => {
  const stack = new OrganizationSourceStack(new App(), 'OrganizationSourceStack', { binding: pipelineBinding });
  expect(stack.account).toBe('222222222222'); expect(stack.region).toBe('us-west-2');
  const template = Template.fromStack(stack);
  template.resourceCountIs('AWS::CodeCommit::Repository', 1);
  template.hasResourceProperties('AWS::CodeCommit::Repository', { RepositoryName: 'organization' });
  expect(Object.values(template.findResources('AWS::CodeCommit::Repository'))[0].DeletionPolicy).toBe('Retain');
  for (const type of ['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::Events::Rule', 'AWS::Events::EventBus']) template.resourceCountIs(type, 0);
});
