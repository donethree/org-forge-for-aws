import { expect, test } from 'vitest';
import { deriveOrganizationPipelineLogGroups } from '../lib/access/diagnostics-log-scope.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';

export function pipelineFixture(): OwnedStackSnapshot {
  return { stackName: 'OrganizationPipelineStack',
    stackId: 'arn:aws:cloudformation:us-west-2:222222222222:stack/OrganizationPipelineStack/fixture',
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' },
    outputs: {}, physicalIds: { Pipeline: 'OrgForgeOrganizationPipeline', Synth: 'InstalledSynth', Reconcile: 'InstalledReconcile', Update: 'InstalledUpdate' },
    template: { Resources: {
      Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'OrgForgeOrganizationPipeline' } },
      Synth: { Type: 'AWS::CodeBuild::Project' },
      Reconcile: { Type: 'AWS::CodeBuild::Project' },
      Update: { Type: 'AWS::CodeBuild::Project', Properties: { LogsConfig: { CloudWatchLogs: { Status: 'ENABLED', GroupName: '/custom/update' } } } },
    } } };
}
const scope = (stack = pipelineFixture()) => deriveOrganizationPipelineLogGroups({ stack,
  installationId: 'org-forge:111111111111:o-example', expectedAccountId: '222222222222', expectedRegion: 'us-west-2' });

test('pipeline scope uses installed project physical IDs and explicit native CodeBuild GroupName', () => {
  expect(scope()).toEqual({ accountId: '222222222222', region: 'us-west-2',
    logGroupNames: ['/aws/codebuild/InstalledReconcile', '/aws/codebuild/InstalledSynth', '/custom/update'] });
});

test('the exact ImportAccounts action does not expand core log grants', () => {
  const stack = pipelineFixture();
  stack.template.Resources.Import = { Type: 'AWS::CodeBuild::Project', Properties: { Name: 'OrgForgeImportAccounts' } };
  stack.physicalIds.Import = 'OrgForgeImportAccounts';
  stack.template.Resources.Pipeline.Properties!.Stages = [{ Name: 'Foundation', Actions: [{ Name: 'ImportAccounts',
    ActionTypeId: { Provider: 'CodeBuild', Category: 'Build' }, Configuration: { ProjectName: { Ref: 'Import' } } }] }];
  expect(scope(stack)).toEqual(scope());
  stack.template.Resources.Pipeline.Properties!.Stages = [];
  expect(scope(stack).logGroupNames).toContain('/aws/codebuild/OrgForgeImportAccounts');
});

test.each(['missing', 'foreign', 'region', 'status', 'name', 'physical', 'intrinsic', 'disabled', 'unknown', 'no-projects'])('log scope fails closed for %s evidence', (failure) => {
  const stack = pipelineFixture();
  if (failure === 'foreign') stack.tags = {};
  if (failure === 'region') stack.stackId = stack.stackId.replace('us-west-2', 'eu-west-1');
  if (failure === 'status') stack.status = 'UPDATE_IN_PROGRESS';
  if (failure === 'name') stack.template.Resources.Pipeline.Properties!.Name = 'application';
  if (failure === 'physical') delete stack.physicalIds.Synth;
  if (failure === 'intrinsic') stack.template.Resources.Update.Properties!.LogsConfig = { CloudWatchLogs: { GroupName: { Ref: 'Unknown' }, Status: 'ENABLED' } };
  if (failure === 'disabled') stack.template.Resources.Synth.Properties = { LogsConfig: { CloudWatchLogs: { Status: 'DISABLED' }, S3Logs: { Status: 'ENABLED' } } };
  if (failure === 'unknown') stack.template.Resources.Synth.Properties = { LogsConfig: { Unrecognized: true } };
  if (failure === 'no-projects') for (const id of ['Synth', 'Reconcile', 'Update']) delete stack.template.Resources[id];
  expect(() => scope(failure === 'missing' ? null as unknown as OwnedStackSnapshot : stack)).toThrow(/pipeline|log|project|ownership/i);
});

test('duplicate resolved log groups are deterministic and wildcard group names are rejected', () => {
  const stack = pipelineFixture();
  stack.template.Resources.Reconcile.Properties = structuredClone(stack.template.Resources.Update.Properties);
  expect(scope(stack).logGroupNames).toEqual(['/aws/codebuild/InstalledSynth', '/custom/update']);
  (stack.template.Resources.Update.Properties!.LogsConfig as any).CloudWatchLogs.GroupName = '/aws/codebuild/*';
  expect(() => scope(stack)).toThrow(/log/i);
});
