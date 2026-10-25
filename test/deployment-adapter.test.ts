import { expect, test } from 'vitest';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createDeploymentAdapter } from '../lib/pipeline/deployment-adapter.js';
import type { DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';

const installationId = 'org-forge:111111111111:o-example';
function target(accountId: string, region = 'us-west-2', stackName = 'OrgForgeAccessMemberAssignmentsStack', purpose: DeploymentTarget['purpose'] = 'assignments'): DeploymentTarget {
  const kind = accountId === '111111111111' ? 'management' : 'member';
  return { key: `${kind}/${accountId}/${region}/${stackName}`, kind, accountId, region, stackName, purpose, action: 'deploy' };
}
function fixture() {
  const calls: { account: string; region: string; name: string; input: any }[] = [];
  const waits: string[] = [];
  const assumed: string[] = [];
  const commands: any[] = [];
  const clients = (account: string, region: string) => {
    let exists = true;
    const cfn = { async send(command: any) {
      const name = command.constructor.name; const input = command.input;
      calls.push({ account, region, name, input });
      if (name === 'DescribeStacksCommand') {
        if (!exists) throw Object.assign(new Error(`Stack with id ${input.StackName} does not exist`), { name: 'ValidationError' });
        return { Stacks: [{ StackName: input.StackName, StackId: `arn:aws:cloudformation:${region}:${account}:stack/${input.StackName}/native`, StackStatus: 'UPDATE_COMPLETE',
          Tags: [{ Key: 'org-forge:installation', Value: installationId }], Outputs: [] }] };
      }
      if (name === 'GetTemplateCommand') return { TemplateBody: '{"Resources":{"Assignment":{"Type":"AWS::SSO::Assignment"}}}' };
      if (name === 'ListStackResourcesCommand') return { StackResourceSummaries: [] };
      if (name === 'DeleteStackCommand') { exists = false; return {}; }
      return {};
    } } as unknown as CloudFormationClient;
    const codepipeline = { async send(command: any) {
      calls.push({ account, region, name: command.constructor.name, input: command.input });
      return command.input.nextToken ? { pipelineExecutionSummaries: [{ pipelineExecutionId: 'stopping', status: 'Stopping' }] }
        : { pipelineExecutionSummaries: [{ pipelineExecutionId: 'live', status: 'InProgress' }, { pipelineExecutionId: 'done', status: 'Succeeded' }], nextToken: 'second' };
    } } as unknown as CodePipelineClient;
    return { cfn, codepipeline, env: { ...process.env, AWS_ACCESS_KEY_ID: 'MEMBER', AWS_SECRET_ACCESS_KEY: 'secret', AWS_SESSION_TOKEN: 'token', AWS_PROFILE: 'unrelated' } };
  };
  const management = clients('111111111111', 'us-west-2');
  const adapter = createDeploymentAdapter({ managementClient: management.cfn, managementAccountId: '111111111111', homeRegion: 'us-west-2', installationId,
    async assumeAccount(account, region) { assumed.push(`${account}/${region}`); return clients(account, region); },
    async waitFor(_client, state) { waits.push(state); },
    async run(cmd, args, opts) { commands.push({ cmd, args, opts }); return { stdout: '', exitCode: 0 }; },
  });
  return { adapter, calls, waits, assumed, commands };
}

test('native reads use the target account/region, never a client left over from another target', async () => {
  const f = fixture();
  await f.adapter.readTarget(target('222222222222'));
  await f.adapter.readTarget(target('666666666666', 'eu-west-1'));
  await f.adapter.readTarget(target('111111111111', 'us-west-2', 'OrgForgeAccessAssignmentsStack'));
  expect(f.assumed).toEqual(['222222222222/us-west-2', '666666666666/eu-west-1']);
  expect(f.calls.filter((c) => c.name === 'GetTemplateCommand').map((c) => [c.account, c.region]))
    .toEqual([['222222222222', 'us-west-2'], ['666666666666', 'eu-west-1'], ['111111111111', 'us-west-2']]);
});

test('native deploys carry installation tags and deletion is restricted to assignment-only stacks with a waiter', async () => {
  const f = fixture(); const t = target('111111111111', 'us-west-2', 'OrgForgeAccessAssignmentsStack');
  await f.adapter.deployTarget(t, { Resources: { Assignment: { Type: 'AWS::SSO::Assignment' } } });
  const create = f.calls.find((c) => c.name === 'CreateChangeSetCommand')!;
  expect(create.input.Tags).toEqual([{ Key: 'org-forge:installation', Value: installationId }]);
  expect(create.input.RoleARN).toBeUndefined();
  const deleted = { ...t, action: 'delete' as const };
  await f.adapter.deleteTarget(deleted); await f.adapter.waitDeleted(deleted);
  expect(f.calls.find((c) => c.name === 'DeleteStackCommand')?.input).toEqual({ StackName: 'OrgForgeAccessAssignmentsStack' });
  expect(f.waits).toContain('StackDeleteComplete');
  await expect(f.adapter.deleteTarget({ ...deleted, stackName: 'OrgForgeBootstrapStack', purpose: 'inventory' })).rejects.toThrow();
  expect(f.calls.filter((c) => c.name === 'DeleteStackCommand')).toHaveLength(1);
});

test('pipeline inspection exhausts read-only execution pages and includes stopping work', async () => {
  const f = fixture(); const t = { ...target('222222222222', 'us-west-2', 'OrgForgeProjectPipelinePayments', 'pipeline'), projectKey: 'payments' };
  const ids = await f.adapter.runningExecutions(t, { stackName: t.stackName, stackId: '', status: 'UPDATE_COMPLETE', outputs: {}, physicalIds: {}, tags: {},
    template: { Resources: { Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'PaymentsPipeline' } } } } });
  expect(ids).toEqual(['live', 'stopping']);
  expect(f.calls.map((c) => c.name)).toEqual(['ListPipelineExecutionsCommand', 'ListPipelineExecutionsCommand']);
  expect(f.calls[1].input).toMatchObject({ pipelineName: 'PaymentsPipeline', nextToken: 'second' });
});

test('management targets outside the bound home account/region refuse before any SDK call', async () => {
  const f = fixture();
  await expect(f.adapter.readTarget(target('111111111111', 'eu-west-1', 'OrgForgeBootstrapStack', 'inventory'))).rejects.toThrow(/management|region/i);
  expect(f.calls).toEqual([]);
});
