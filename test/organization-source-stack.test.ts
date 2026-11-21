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
  expect(repositories).toHaveLength(1); expect(repositories[0].repositoryName).toBe('organization'); expect(repositories[0].cfnOptions.deletionPolicy).toBe('Retain');
  expect(resources.some((r) => ['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::Events::Rule', 'AWS::Events::EventBus'].includes(r.cfnResourceType))).toBe(false);
});
