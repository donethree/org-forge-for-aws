import { expect, test, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STSClient } from '@aws-sdk/client-sts';
import { nativeContext } from './fixtures/native-context.js';
import { inspectPipeline } from '../bin/support/pipeline-inspection.js';
import { parsePipelineArgs } from '../bin/support/arguments.js';
import { readExecutionLogs } from '../bin/support/pipeline-logs.js';
import { grantedLogGroups } from '../bin/support/pipeline-log-scope.js';
import { pipelineRuntime } from '../bin/support/pipeline-runtime.js';

const execution = '12345678-1234-1234-1234-123456789abc';
const older = '22345678-1234-1234-1234-123456789abc';
function fixture() {
  const f = nativeContext(true); f.config.identity.permissions.diagnostics.enabled = true;
  f.config.projects[0].pipelineDiagnostics = { pipelines: [{ name: 'PaymentsDelivery', stackName: 'PaymentsPipeline', account: { environment: 'beta' } }] };
  const selected: any = { pipelineName: 'OrgForgeOrganizationPipeline', pipelineExecutionId: execution, status: 'InProgress',
    artifactRevisions: [{ name: 'Source', revisionId: 'a'.repeat(40) }] };
  const actions: any[] = [{ pipelineExecutionId: execution, stageName: 'Approve', actionName: 'Approve', status: 'InProgress',
    startTime: new Date('2026-11-20T00:00:00Z'), input: { actionTypeId: { category: 'Approval', provider: 'Manual', owner: 'AWS', version: '1' } } }];
  const deps: any = { config: f.config, async inventory() { return f.context.inventory; }, async verify() {},
    async listExecutions(_location: any, token?: string) { return token ? { pipelineExecutionSummaries: [{ pipelineExecutionId: older, startTime: new Date('2026-11-19T00:00:00Z') }] }
      : { pipelineExecutionSummaries: [{ pipelineExecutionId: execution, startTime: new Date('2026-11-20T00:00:00Z') }], nextToken: 'page2' }; },
    async getExecution(location: any, id: string) { return { ...selected, pipelineName: location.name, pipelineExecutionId: id }; },
    async listActions(_location: any, id: string) { return { actionExecutionDetails: actions.map((a) => ({ ...a, pipelineExecutionId: id })) }; },
  };
  return { ...f, deps, actions, selected };
}

test('organization status automatically selects org-infra-debug and exact execution/revision', async () => {
  const f = fixture(); const report = await inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps);
  expect(report.location).toMatchObject({ profile: 'org-infra-debug', accountId: '222222222222', region: 'us-west-2', name: 'OrgForgeOrganizationPipeline' });
  expect(report.execution?.pipelineExecutionId).toBe(execution);
  expect(report.execution?.artifactRevisions?.[0].revisionId).toBe('a'.repeat(40));
  expect(report.actions[0]).toMatchObject({ stageName: 'Approve', actionName: 'Approve', status: 'InProgress' });
});
test('project status routes only through the explicitly registered environment without profile arguments', async () => {
  const f = fixture();
  f.config.projects[0].pipelineDiagnostics!.pipelines[0].region = 'eu-west-1';
  expect((await inspectPipeline(parsePipelineArgs(['status', '--project', 'payments', '--pipeline', 'PaymentsDelivery']), f.deps)).location)
    .toMatchObject({ profile: 'payments-beta-debug', accountId: '666666666666', region: 'eu-west-1' });
  Reflect.deleteProperty(f.config.projects[0].pipelineDiagnostics!.pipelines[0], 'account');
  await expect(inspectPipeline(parsePipelineArgs(['status', '--project', 'payments', '--pipeline', 'PaymentsDelivery']), f.deps)).rejects.toThrow(/explicit environment/);
});
test('explicit executions never fall back to newest execution, and empty history is distinct', async () => {
  const f = fixture(); f.deps.listExecutions = async () => { throw new Error('must not list unrelated executions'); };
  expect((await inspectPipeline(parsePipelineArgs(['status', '--org', '--execution', older]), f.deps)).execution?.pipelineExecutionId).toBe(older);
  f.deps.listExecutions = async () => ({ pipelineExecutionSummaries: [] });
  const report = await inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps);
  expect(report.execution).toBeUndefined(); expect(report.actions).toEqual([]);
});
test('unregistered pipelines, wrong roles and mixed execution actions fail closed', async () => {
  const f = fixture();
  await expect(inspectPipeline(parsePipelineArgs(['status', '--project', 'payments', '--pipeline', 'Foreign']), f.deps)).rejects.toThrow(/register/i);
  f.deps.verify = async () => { throw new Error('wrong diagnostics role'); };
  await expect(inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps)).rejects.toThrow(/role/);
  f.deps.verify = async () => {};
  f.deps.listActions = async () => ({ actionExecutionDetails: [{ ...f.actions[0], pipelineExecutionId: older }] });
  await expect(inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps)).rejects.toThrow(/execution/i);
});
test('repeated execution/action pagination tokens cannot produce a falsely complete report', async () => {
  const f = fixture(); f.deps.listExecutions = async () => ({ pipelineExecutionSummaries: [], nextToken: 'repeat' });
  await expect(inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps)).rejects.toThrow(/pagination/i);
  f.deps.listExecutions = async () => ({ pipelineExecutionSummaries: [{ pipelineExecutionId: execution, startTime: new Date() }] });
  f.deps.listActions = async () => ({ actionExecutionDetails: [], nextToken: 'repeat' });
  await expect(inspectPipeline(parsePipelineArgs(['status', '--org']), f.deps)).rejects.toThrow(/pagination/i);
});

function logFixture() {
  const location = { installationId: 'org-forge:111111111111:o-example', name: 'OrgForgeOrganizationPipeline', stackName: 'OrganizationPipelineStack',
    accountId: '222222222222', region: 'us-west-2', profile: 'org-infra-debug' };
  const id = 'AppBuild:12345678-1234-1234-1234-123456789abc';
  const actions: any[] = [{ pipelineExecutionId: execution, stageName: 'Build', actionName: 'Compile', status: 'Succeeded', input: {
    region: 'us-west-2', configuration: { ProjectName: 'AppBuild' }, actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' } },
    output: { executionResult: { externalExecutionId: id } } }];
  const build: any = { id, arn: `arn:aws:codebuild:us-west-2:222222222222:build/${id}`, projectName: 'AppBuild', initiator: 'codepipeline/OrgForgeOrganizationPipeline',
    buildStatus: 'SUCCEEDED', logs: { groupName: '/aws/codebuild/AppBuild', streamName: 'specific-execution' } };
  const reader: any = {
    async scope() { return { accountId: location.accountId, region: location.region, projects: ['AppBuild'], logGroupNames: ['/aws/codebuild/AppBuild'] }; },
    async builds(_location: any, ids: string[]) { if (ids.join() !== id) throw new Error('wrong requested build'); return [build]; },
    async batches() { throw new Error('not a batch'); },
    async events(_location: any, group: string, stream: string, token?: string) {
      if (group !== build.logs.groupName || stream !== build.logs.streamName) throw new Error('wrong requested stream');
      return token ? { events: [], nextForwardToken: 'done' } : { events: [{ timestamp: 1000, message: 'compiler output' }], nextForwardToken: 'done' };
    },
  };
  return { location, id, actions, build, reader };
}
test('logs bind the selected action build to its real stream, not newest project build', async () => {
  const f = logFixture(); const result = await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 });
  expect(result.streams[0]).toMatchObject({ buildId: f.id, group: '/aws/codebuild/AppBuild', stream: 'specific-execution', events: [{ timestamp: 1000, message: 'compiler output' }] });
  expect(result.errors).toEqual([]); expect(result.truncated).toBe(false);
});
test('wrong accounts, project identity and unapproved groups cannot be fetched', async () => {
  const f = logFixture(); f.build.arn = f.build.arn.replace('222222222222', '999999999999');
  expect((await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 })).errors.join()).toMatch(/identity|account/i);
  f.build.arn = `arn:aws:codebuild:us-west-2:222222222222:build/${f.id}`; f.build.logs.groupName = '/aws/lambda/runtime';
  expect((await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 })).errors.join()).toMatch(/scope|group/i);
  f.actions[0].pipelineExecutionId = older;
  await expect(readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 })).rejects.toThrow(/execution/i);
});
test('bounded log output reports truncation and stream denials report partial failure', async () => {
  const f = logFixture();
  f.reader.events = async () => ({ events: [{ timestamp: 1000, message: 'first' }, { timestamp: 2000, message: 'second' }], nextForwardToken: 'next' });
  const limited = await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 1 });
  expect(limited.streams[0].events).toHaveLength(1); expect(limited.truncated).toBe(true);
  f.reader.events = async () => { throw new Error('AccessDenied'); };
  expect((await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 })).errors.join()).toContain('AccessDenied');
});
test('batch logs bind current/prior child builds to the selected batch only', async () => {
  const f = logFixture(); const child = 'AppBuild:22345678-1234-1234-1234-123456789abc'; const previous = 'AppBuild:32345678-1234-1234-1234-123456789abc';
  f.actions[0].input.configuration.BatchEnabled = 'true';
  f.reader.batches = async (_location: any, ids: string[]) => { expect(ids).toEqual([f.id]); return [{ id: f.id,
    arn: `arn:aws:codebuild:us-west-2:222222222222:build-batch/${f.id}`, projectName: 'AppBuild', initiator: 'codepipeline/OrgForgeOrganizationPipeline',
    buildGroups: [{ currentBuildSummary: { arn: `arn:aws:codebuild:us-west-2:222222222222:build/${child}` },
      priorBuildSummaryList: [{ arn: `arn:aws:codebuild:us-west-2:222222222222:build/${previous}` }] }] }]; };
  f.reader.builds = async (_location: any, ids: string[]) => ids.map((id) => ({ ...f.build, id, arn: `arn:aws:codebuild:us-west-2:222222222222:build/${id}`,
    logs: { groupName: '/aws/codebuild/AppBuild', streamName: id } }));
  f.reader.events = async (_location: any, _group: string, stream: string, token?: string) => token ? { events: [], nextForwardToken: 'end' }
    : { events: [{ timestamp: 1000, message: stream }], nextForwardToken: 'end' };
  const result = await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 });
  expect(result.errors).toEqual([]); expect(result.streams.map((s: any) => s.buildId).sort()).toEqual([child, previous]);
});

test('partially started batches identify each pending current child even when other attempts have logs', async () => {
  const f = logFixture(); f.actions[0].input.configuration.BatchEnabled = 'true';
  const child = 'AppBuild:22345678-1234-1234-1234-123456789abc';
  f.reader.batches = async () => [{ id: f.id, arn: `arn:aws:codebuild:us-west-2:222222222222:build-batch/${f.id}`, projectName: 'AppBuild', initiator: 'codepipeline/OrgForgeOrganizationPipeline', buildGroups: [
    { identifier: 'ready', currentBuildSummary: { arn: `arn:aws:codebuild:us-west-2:222222222222:build/${child}` } },
    { identifier: 'not-started', currentBuildSummary: undefined },
    { identifier: 'retry-pending', priorBuildSummaryList: [{ arn: `arn:aws:codebuild:us-west-2:222222222222:build/${child}` }] },
  ] }];
  f.reader.builds = async (_location: any, ids: string[]) => ids.map((id) => ({ ...f.build, id, arn: `arn:aws:codebuild:us-west-2:222222222222:build/${id}` }));
  const result = await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 });
  expect(result.streams).toHaveLength(1);
  expect(result.notes.join()).toMatch(/not-started.*pending/i);
  expect(result.notes.join()).toMatch(/retry-pending.*pending/i);
});
test('pending and non-CodeBuild actions have explicit metadata notes, and ambiguous action names fail', async () => {
  const f = logFixture(); delete f.actions[0].output;
  expect((await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 })).notes.join()).toMatch(/pending|not.*started/i);
  f.actions.push({ ...f.actions[0], stageName: 'Test' });
  await expect(readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200, action: 'Compile' })).rejects.toThrow(/ambiguous/i);
  f.actions[0].input.actionTypeId.provider = 'CloudFormation';
  expect((await readExecutionLogs(f.location, execution, [f.actions[0]], f.reader, { limit: 200 })).notes.join()).toMatch(/CodeBuild|metadata/i);
});
test('deployed log scopes accept exact group ARNs only for the selected account/region', () => {
  const f = logFixture(); const policy = { Statement: [{ Effect: 'Allow', Action: ['logs:GetLogEvents'], Resource: [
    'arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/AppBuild:*',
    'arn:aws:logs:us-west-2:999999999999:log-group:/aws/codebuild/Other:*',
  ] }] };
  expect(grantedLogGroups(policy, f.location)).toEqual(['/aws/codebuild/AppBuild']);
  policy.Statement[0].Resource = ['arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/*:*'];
  expect(grantedLogGroups(policy, f.location)).toEqual([]);
});

test('cyclic log pagination is a partial error, not silent truncation or an infinite loop', async () => {
  const f = logFixture(); let page = 0;
  f.reader.events = async () => ({ events: [], nextForwardToken: ++page % 2 ? 'a' : 'b' });
  const report = await readExecutionLogs(f.location, execution, f.actions, f.reader, { limit: 200 });
  expect(report.errors.join()).toMatch(/cyclic|pagination/i);
});

test('runtime rejects administrator profiles before reaching the AWS transport boundary', async () => {
  const f = fixture(); const dir = mkdtempSync(join(tmpdir(), 'forge-runtime-test-'));
  const configFile = join(dir, 'config'); const credentialsFile = join(dir, 'credentials');
  const transport = vi.spyOn(STSClient.prototype, 'send').mockImplementation(async () => { throw new Error('unexpected AWS transport'); });
  try {
    writeFileSync(configFile, '[profile management-debug]\nsso_session = testing\nsso_account_id = 111111111111\nsso_role_name = BootstrapAdministrator\nregion = us-west-2\n');
    writeFileSync(credentialsFile, '');
    await expect(pipelineRuntime(f.config, { configFile, credentialsFile }).inventory()).rejects.toThrow(/direct diagnostics SSO/i);
  } finally { transport.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});
