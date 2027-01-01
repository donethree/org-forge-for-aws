import { App, CfnResource } from 'aws-cdk-lib';
import { CfnRepository } from 'aws-cdk-lib/aws-codecommit';
import { expect, test } from 'vitest';
import { OrganizationSourceStack } from '../lib/infrastructure/organization-source-stack.js';
import { pipelineBinding } from './fixtures/pipeline.js';

test('organization repository constructor binds org-infra and retains its repository without forwarding identities', () => {
  const stack = new OrganizationSourceStack(new App({ autoSynth: false }), 'Source', { binding: pipelineBinding });
  expect(stack.account).toBe('222222222222'); expect(stack.region).toBe('us-west-2');
  const resources = stack.node.findAll().filter((n): n is CfnResource => n instanceof CfnResource);
  const repositories = resources.filter((n): n is CfnRepository => n instanceof CfnRepository);
  expect(repositories).toHaveLength(1);
  const [repo] = repositories;
  expect(stack.resolve(repo.logicalId)).toBe('OrganizationRepositoryEF5E471F');
  expect(repo.repositoryName).toBe('organization');
  expect(repo.cfnOptions.deletionPolicy).toBe('Retain');
  expect(repo.cfnOptions.updateReplacePolicy).toBe('Retain');
  expect(resources.some((r) => ['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::Events::Rule', 'AWS::Events::EventBus'].includes(r.cfnResourceType))).toBe(false);
});
