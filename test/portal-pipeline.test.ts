import { App } from 'aws-cdk-lib';
import { CfnProject } from 'aws-cdk-lib/aws-codebuild';
import { CfnPipeline } from 'aws-cdk-lib/aws-codepipeline';
import { CfnRole } from 'aws-cdk-lib/aws-iam';
import { describe, expect, it } from 'vitest';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { pipelineBinding } from './fixtures/pipeline.js';

describe('foundation pipeline while portal delivery is unavailable', () => {
  it.each([false, true])('keeps the native foundation flow without portal projects or roles (Imports=%s)', (withImports) => {
    const stack = new OrganizationPipelineStack(new App({ autoSynth: false }), 'Pipeline', {
      binding: pipelineBinding, organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org'),
      importedAccounts: withImports ? [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }] : undefined,
    });
    const constructs = stack.node.findAll();
    const pipelines = constructs.filter((node): node is CfnPipeline => node instanceof CfnPipeline);
    expect(pipelines).toHaveLength(1);
    const stages: { name: string; actions: { name: string }[] }[] = stack.resolve(pipelines[0].stages);
    expect(stages.find(({ name }) => name === 'Foundation')?.actions.map(({ name }) => name))
      .toEqual(withImports ? ['ApproveFoundation', 'Reconcile', 'ImportAccounts'] : ['ApproveFoundation', 'Reconcile']);
    const buildOrRole = constructs.filter((node) => node instanceof CfnProject || node instanceof CfnRole);
    expect(buildOrRole.some((node) => /Portal/i.test(node.node.path))).toBe(false);
    expect(stages.flatMap(({ actions }) => actions).some(({ name }) => /^Portal/.test(name))).toBe(false);
  });
});
