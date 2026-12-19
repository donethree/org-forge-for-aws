import { expect, test } from 'vitest';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { createInventoryReader, readCloudTrailStack } from '../lib/inventory/cfn-adapter.js';

test('reads original templates and all physical resource pages', async () => {
  const requests: { command: string; input: any }[] = [];
  const client = { async send(command: any) {
    requests.push({ command: command.constructor.name, input: command.input });
    switch (command.constructor.name) {
      case 'DescribeStacksCommand': return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackId: 'stack-id',
        StackStatus: 'UPDATE_COMPLETE', Outputs: [{ OutputKey: 'Id', OutputValue: '222222222222' }],
        Tags: [{ Key: 'org-forge:installation', Value: 'installation' }] }] };
      case 'GetTemplateCommand': return { TemplateBody: JSON.stringify({ Resources: { A: { Type: 'AWS::Organizations::Account' } } }) };
      case 'ListStackResourcesCommand': return command.input.NextToken
        ? { StackResourceSummaries: [{ LogicalResourceId: 'B', PhysicalResourceId: '333333333333' }] }
        : { StackResourceSummaries: [{ LogicalResourceId: 'A', PhysicalResourceId: '222222222222' }], NextToken: 'page-2' };
      default: throw new Error('unexpected command');
    }
  } } as unknown as CloudFormationClient;
  const result = await createInventoryReader(client).readStack('OrgForgeBootstrapStack');
  expect(result?.physicalIds).toEqual({ A: '222222222222', B: '333333333333' });
  expect(result?.outputs).toEqual({ Id: '222222222222' });
  expect(requests.find((r) => r.command === 'GetTemplateCommand')?.input).toEqual({ StackName: 'stack-id', TemplateStage: 'Original' });
});

test('listing exhausts pages and admits only installation-tagged stacks, not names alone', async () => {
  const client = { async send(command: any) {
    switch (command.constructor.name) {
      case 'ListStacksCommand': return command.input.NextToken
        ? { StackSummaries: [{ StackName: 'OrgForgeForeign', StackStatus: 'CREATE_COMPLETE' }] }
        : { StackSummaries: [{ StackName: 'UnrelatedWorkload', StackStatus: 'CREATE_COMPLETE' },
          { StackName: 'OrgForgeBootstrapStack', StackStatus: 'CREATE_COMPLETE' }], NextToken: 'next' };
      case 'DescribeStacksCommand':
        if (command.input.StackName === 'UnrelatedWorkload') throw new Error('AccessDenied: role cannot read unrelated workloads');
        return { Stacks: [{ StackName: command.input.StackName, Tags: [
        { Key: 'org-forge:installation', Value: command.input.StackName === 'OrgForgeForeign' ? 'foreign' : 'installation' },
      ] }] };
      default: throw new Error(`unexpected ${command.constructor.name}`);
    }
  } } as unknown as CloudFormationClient;
  expect(await createInventoryReader(client).listOwnedStackNames('installation')).toEqual(['OrgForgeBootstrapStack']);
});

test('only precise missing-stack error becomes null, never access denial', async () => {
  const missing = { async send() { throw Object.assign(new Error('Stack with id missing does not exist'), { name: 'ValidationError' }); } };
  expect(await createInventoryReader(missing as unknown as CloudFormationClient).readStack('missing')).toBeNull();
  const denied = { async send() { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); } };
  await expect(createInventoryReader(denied as unknown as CloudFormationClient).readStack('missing')).rejects.toThrow('denied');
});

test('management discovery skips only the exact dedicated trail name before DescribeStacks', async () => {
  const examined: string[] = [];
  const client = { async send(command: any) {
    if (command.constructor.name === 'ListStacksCommand') return { StackSummaries: [
      { StackName: 'OrgForgeCloudTrailStack', StackId: 'dedicated-arn' },
      { StackName: 'OrgForgeCloudTrailStackOther', StackId: 'lookalike-arn' },
      { StackName: 'OrgForgeCloudTrailArchiveStack', StackId: 'archive-namesake-arn' },
    ] };
    if (command.constructor.name !== 'DescribeStacksCommand') throw new Error('unexpected command');
    examined.push(command.input.StackName);
    return { Stacks: [{ Tags: [{ Key: 'org-forge:installation', Value: 'installation' }] }] };
  } } as unknown as CloudFormationClient;
  expect(await createInventoryReader(client).listOwnedStackNames('installation'))
    .toEqual(['OrgForgeCloudTrailArchiveStack', 'OrgForgeCloudTrailStackOther']);
  expect(examined).toEqual(['lookalike-arn', 'archive-namesake-arn']);
});

const trailName = 'OrgForgeCloudTrailStack';
const trailStackId = `arn:aws:cloudformation:us-west-2:111111111111:stack/${trailName}/one`;

test('dedicated CloudTrail review checks only the pinned stack before evidence is available', async () => {
  const requests: string[] = [];
  const client = { async send(command: any) {
    requests.push(command.constructor.name);
    expect(command.input).toEqual({ StackName: trailStackId });
    return { Stacks: [{ StackName: trailName, StackId: trailStackId, StackStatus: 'REVIEW_IN_PROGRESS' }] };
  } } as unknown as CloudFormationClient;
  expect(await readCloudTrailStack(client, trailStackId)).toEqual({ stackName: trailName, stackId: trailStackId, status: 'REVIEW_IN_PROGRESS', tags: {} });
  expect(requests).toEqual(['DescribeStacksCommand']);
});

test('the scoped CloudTrail adapter refuses a native service role before reading evidence', async () => {
  const requests: string[] = [];
  const client = { async send(command: any) {
    requests.push(command.constructor.name);
    return { Stacks: [{ StackName: trailName, StackId: trailStackId, StackStatus: 'CREATE_COMPLETE', RoleARN: 'arn:aws:iam::111111111111:role/foreign' }] };
  } } as unknown as CloudFormationClient;
  await expect(readCloudTrailStack(client, trailStackId)).rejects.toThrow(/RoleARN.*recovery/);
  expect(requests).toEqual(['DescribeStacksCommand']);
});
