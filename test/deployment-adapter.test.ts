import { expect, test } from 'vitest';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createDeploymentAdapter } from '../lib/pipeline/deployment-adapter.js';
import type { DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { platformToolkitSpec } from '../lib/bootstrap/platform-toolkit.js';
import { renderToolkitTemplate } from '../lib/bootstrap/toolkit-template.js';
import type { CfnTemplate } from '../lib/inventory/types.js';

const installationId = 'org-forge:111111111111:o-example';
function target(accountId: string, region = 'us-west-2', stackName = 'OrgForgeAccessMemberAssignmentsStack', purpose: DeploymentTarget['purpose'] = 'assignments'): DeploymentTarget {
  const kind = accountId === '111111111111' ? 'management' : 'member';
  return { key: `${kind}/${accountId}/${region}/${stackName}`, kind, accountId, region, stackName, purpose, action: 'deploy', updateOwner: 'foundation' };
}
function fixture() {
  const calls: { account: string; region: string; name: string; input: any }[] = [];
  const waits: string[] = [];
  const assumed: string[] = [];
  const clients = (account: string, region: string) => {
    let exists = true;
    const cfn = { async send(command: any) {
      const name = command.constructor.name; const input = command.input;
      calls.push({ account, region, name, input });
      if (name === 'DescribeStacksCommand') {
        if (!exists) throw Object.assign(new Error(`Stack with id ${input.StackName} does not exist`), { name: 'ValidationError' });
        const stackName = input.StackName.startsWith('arn:') ? input.StackName.split(':stack/')[1].split('/')[0] : input.StackName;
        return { Stacks: [{ StackName: stackName, StackId: `arn:aws:cloudformation:${region}:${account}:stack/${stackName}/native`, StackStatus: 'UPDATE_COMPLETE',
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
    return { cfn, codepipeline };
  };
  const management = clients('111111111111', 'us-west-2');
  const adapter = createDeploymentAdapter({ managementClient: management.cfn, managementAccountId: '111111111111', homeRegion: 'us-west-2', installationId,
    async assumeAccount(account, region) { assumed.push(`${account}/${region}`); return clients(account, region); },
    async waitFor(_client, state) { waits.push(state); },
    toolkitSpec: (target) => platformToolkitSpec({ target, installationId, orgInfraAccountId: '222222222222' }),
  });
  return { adapter, calls, waits, assumed };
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
  await f.adapter.deployTarget(t, { Resources: { Assignment: { Type: 'AWS::SSO::Assignment' } } }, `arn:aws:cloudformation:us-west-2:111111111111:stack/${t.stackName}/native`);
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

test('native project foundation change sets carry the project stack tag required by its contract reader', async () => {
  const f = fixture(); const t = { ...target('333333333333', 'us-west-2', 'OfP000000000000-Foundation', 'source'), projectKey: 'payments' };
  await f.adapter.deployTarget(t, { Resources: { Author: { Type: 'AWS::IAM::Role' } } }, `arn:aws:cloudformation:us-west-2:333333333333:stack/${t.stackName}/native`);
  expect(f.calls.find((c) => c.name === 'CreateChangeSetCommand')!.input.Tags).toContainEqual({ Key: 'org-forge:project', Value: 'payments' });
});

test('pipeline inspection exhausts read-only execution pages and includes stopping work', async () => {
  const f = fixture(); const t = target('222222222222', 'us-west-2', 'OrganizationPipelineStack', 'pipeline');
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

test('actual SDK toolkit requests submit owned template bodies/tags, verify physical outputs and never need static environment credentials', async () => {
  const t: DeploymentTarget = { ...target('222222222222', 'us-west-2', 'CDKToolkit', 'baseline'), kind: 'bootstrap', key: 'bootstrap/222222222222/us-west-2/CDKToolkit' };
  const spec = platformToolkitSpec({ target: t, installationId, orgInfraAccountId: '222222222222' });
  const template = renderToolkitTemplate(spec);
  let native: CfnTemplate | undefined; let pending: CfnTemplate;
  const calls: { name: string; input: any }[] = []; const waits: string[] = [];
  const cfn = { async send(command: any) {
    const name = command.constructor.name; const input = command.input; calls.push({ name, input });
    if (name === 'DescribeStacksCommand') return { Stacks: native ? [{ StackName: 'CDKToolkit', StackId: 'arn:aws:cloudformation:us-west-2:222222222222:stack/CDKToolkit/fixture',
      StackStatus: 'CREATE_COMPLETE', Tags: [{ Key: 'org-forge:installation', Value: installationId }], Outputs: [
        { OutputKey: 'BootstrapVersion', OutputValue: '32' }, { OutputKey: 'BucketName', OutputValue: 'cdk-hnb659fds-assets-222222222222-us-west-2' },
        { OutputKey: 'ImageRepositoryName', OutputValue: 'cdk-hnb659fds-container-assets-222222222222-us-west-2' },
        { OutputKey: 'BucketDomainName', OutputValue: 'cdk-hnb659fds-assets-222222222222-us-west-2.s3.us-west-2.amazonaws.com' },
      ] }] : [] };
    if (name === 'GetTemplateCommand') return { TemplateBody: JSON.stringify(native) };
    if (name === 'ListStackResourcesCommand') return { StackResourceSummaries: Object.entries(native!.Resources).map(([id, r]) => ({
      LogicalResourceId: id, ResourceType: r.Type, ResourceStatus: 'CREATE_COMPLETE',
      PhysicalResourceId: String(r.Properties?.RoleName ?? r.Properties?.BucketName ?? r.Properties?.RepositoryName ?? r.Properties?.Name ?? id),
    })) };
    if (name === 'CreateChangeSetCommand') pending = JSON.parse(input.TemplateBody);
    if (name === 'ExecuteChangeSetCommand') native = pending;
    return {};
  } } as unknown as CloudFormationClient;
  const adapter = createDeploymentAdapter({ managementClient: cfn, managementAccountId: '111111111111', homeRegion: 'us-west-2', installationId,
    toolkitSpec: () => spec, async assumeAccount(accountId, region) {
      expect([accountId, region]).toEqual(['222222222222', 'us-west-2']); return { cfn, codepipeline: {} as CodePipelineClient };
    }, async waitFor(_client, state) { waits.push(state); },
  });
  await adapter.bootstrapTarget(t, template, true, null);
  await adapter.bootstrapTarget(t, template, false, 'arn:aws:cloudformation:us-west-2:222222222222:stack/CDKToolkit/fixture');
  const writes = calls.filter((c) => c.name === 'CreateChangeSetCommand');
  expect(writes).toHaveLength(1);
  expect(writes[0].input).toMatchObject({ StackName: 'CDKToolkit', ChangeSetType: 'CREATE', Tags: [{ Key: 'org-forge:installation', Value: installationId }] });
  expect(writes[0].input.TemplateURL).toBeUndefined();
  expect(JSON.parse(writes[0].input.TemplateBody).Resources.CdkBootstrapVersion.Properties).toEqual({ Type: 'String', Name: '/cdk-bootstrap/hnb659fds/version', Value: '32' });
  expect(waits).toEqual(['ChangeSetCreateComplete', 'StackCreateComplete']);
});
