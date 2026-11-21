import { expect, test } from 'vitest';
import { nativeContext } from './fixtures/native-context.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { discoverProjectPipelineLogs, resolveProjectPipeline, createProjectPipelineReader } from '../lib/access/project-pipeline-logs.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';
import { discoverHelperPipeline } from '../bin/support/pipeline-discovery.js';

function fixture() {
  const f = nativeContext(true);
  const input = structuredClone(f.config);
  input.identity.permissions.diagnostics.enabled = true;
  (input.projects[0] as any).pipelineDiagnostics = { pipelines: [{ name: 'PaymentsDelivery', stackName: 'PaymentsPipeline' }] };
  const config = validateOrganizationConfig(input);
  const location = () => resolveProjectPipeline(config, f.context.inventory, 'payments', 'PaymentsDelivery');
  const stack: OwnedStackSnapshot = { stackName: 'PaymentsPipeline', stackId: 'arn:aws:cloudformation:us-west-2:333333333333:stack/PaymentsPipeline/id',
    status: 'UPDATE_COMPLETE', tags: {}, outputs: {}, physicalIds: { Pipeline: 'PaymentsDelivery', Build: 'PaymentsBuild' },
    template: { Resources: { Pipeline: { Type: 'AWS::CodePipeline::Pipeline' }, Build: { Type: 'AWS::CodeBuild::Project' } } } };
  const pipeline: any = { name: 'PaymentsDelivery', stages: [{ name: 'Build', actions: [{ name: 'Build',
    actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' }, configuration: { ProjectName: 'PaymentsBuild' } }] }] };
  const projects: any[] = [{ name: 'PaymentsBuild', arn: 'arn:aws:codebuild:us-west-2:333333333333:project/PaymentsBuild',
    logsConfig: { cloudWatchLogs: { status: 'ENABLED' } } }];
  const stacks = new Map([[stack.stackName, stack]]);
  const reader = { async readStack(name: string) { return stacks.get(name) ?? null; }, async getPipeline() { return pipeline; }, async getProjects() { return projects; } };
  return { ...f, input, config, location, stack, stacks, pipeline, projects, reader };
}

test('registration resolves actual source coordinates without generated identifiers', () => {
  const f = fixture();
  expect(f.location()).toMatchObject({ projectKey: 'payments', accountId: '333333333333', region: 'us-west-2', profile: 'source-debug', name: 'PaymentsDelivery' });
  expect(() => resolveProjectPipeline(f.config, f.context.inventory, 'payments', 'Unknown')).toThrow(/register/i);
});

test('registration rejects duplicate names, foreign environments and disabled diagnostics', () => {
  const f = fixture(); const input: any = f.input;
  input.projects[0].pipelineDiagnostics.pipelines.push({ name: 'PaymentsDelivery', stackName: 'Other' });
  expect(() => validateOrganizationConfig(input)).toThrow(/duplicate/i);
  input.projects[0].pipelineDiagnostics.pipelines.pop();
  input.projects[0].pipelineDiagnostics.pipelines[0].account = { environment: 'foreign' };
  expect(() => validateOrganizationConfig(input)).toThrow(/environment/i);
  delete input.projects[0].pipelineDiagnostics.pipelines[0].account;
  input.identity.permissions.diagnostics.enabled = false;
  expect(() => validateOrganizationConfig(input)).toThrow(/diagnostics/i);
});

test('pipeline proof yields only actual owned CodeBuild log groups', async () => {
  const f = fixture();
  expect(await discoverProjectPipelineLogs(f.location(), f.reader)).toMatchObject({ accountId: '333333333333', region: 'us-west-2',
    logGroupNames: ['/aws/codebuild/PaymentsBuild'], projects: ['PaymentsBuild'] });
  f.stack.physicalIds.Pipeline = 'Other';
  await expect(discoverProjectPipelineLogs(f.location(), f.reader)).rejects.toThrow(/pipeline/i);
});

test('pipeline proof follows real nested ownership, not unrelated projects', async () => {
  const f = fixture(); delete f.stack.physicalIds.Build; delete f.stack.template.Resources.Build;
  f.stack.template.Resources.Child = { Type: 'AWS::CloudFormation::Stack' };
  const child = structuredClone(f.stack); child.stackName = 'Nested'; child.stackId = 'arn:aws:cloudformation:us-west-2:333333333333:stack/Nested/id';
  child.template = { Resources: { Build: { Type: 'AWS::CodeBuild::Project' } } }; child.physicalIds = { Build: 'PaymentsBuild' };
  f.stack.physicalIds.Child = child.stackId; f.stacks.set(child.stackId, child);
  expect((await discoverProjectPipelineLogs(f.location(), f.reader)).projects).toEqual(['PaymentsBuild']);
  child.physicalIds.Build = 'Unrelated';
  await expect(discoverProjectPipelineLogs(f.location(), f.reader)).rejects.toThrow(/owned|project/i);
});

test('normal cross-account deployments are supported but remote builds and unproven custom logs fail', async () => {
  const f = fixture(); f.pipeline.stages[0].actions.push({ name: 'Deploy', roleArn: 'arn:aws:iam::666666666666:role/Deploy',
    actionTypeId: { category: 'Deploy', owner: 'AWS', provider: 'CloudFormation', version: '1' } });
  expect((await discoverProjectPipelineLogs(f.location(), f.reader)).projects).toEqual(['PaymentsBuild']);
  f.pipeline.stages[0].actions[0].roleArn = 'arn:aws:iam::666666666666:role/Build';
  await expect(discoverProjectPipelineLogs(f.location(), f.reader)).rejects.toThrow(/remote|account/i);
  delete f.pipeline.stages[0].actions[0].roleArn;
  f.projects[0].logsConfig.cloudWatchLogs.groupName = '/aws/lambda/runtime';
  await expect(discoverProjectPipelineLogs(f.location(), f.reader)).rejects.toThrow(/group|runtime/i);
});

test.each(['UPDATE_IN_PROGRESS', 'UPDATE_ROLLBACK_COMPLETE'])('grants reject unhealthy owning stack %s', async (status) => {
  const f = fixture(); f.stack.status = status;
  await expect(discoverProjectPipelineLogs(f.location(), f.reader)).rejects.toThrow(/health|complete/i);
  expect((await discoverHelperPipeline(f.location(), f.reader)).projects).toEqual(['PaymentsBuild']);
});

test('pipeline stack reads support actual YAML CloudFormation templates', async () => {
  const client = { async send(command: any) {
    if (command.constructor.name === 'DescribeStacksCommand') return { Stacks: [{ StackName: 'PaymentsPipeline', StackId: 'arn:aws:cloudformation:us-west-2:333333333333:stack/PaymentsPipeline/id', StackStatus: 'UPDATE_COMPLETE' }] };
    if (command.constructor.name === 'GetTemplateCommand') return { TemplateBody: 'Resources:\n  Build:\n    Type: AWS::CodeBuild::Project\n' };
    return { StackResourceSummaries: [{ LogicalResourceId: 'Build', PhysicalResourceId: 'PaymentsBuild' }] };
  } };
  expect((await createProjectPipelineReader({ cfn: client as never, codepipeline: {} as never, codebuild: {} as never }).readStack('PaymentsPipeline'))?.template.Resources.Build.Type).toBe('AWS::CodeBuild::Project');
});
