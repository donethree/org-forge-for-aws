import { expect, test } from 'vitest';
import { loadLiveInventory } from '../lib/inventory/live-reader.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import type { STSClient } from '@aws-sdk/client-sts';

test('live reader uses the assumed caller and Organizations State, never a source-file account id', async () => {
  const { snapshots } = inventorySnapshots();
  const cfn = { async send(command: any) {
    if (command.constructor.name === 'ListStacksCommand') return { StackSummaries: [] };
    const name = command.input.StackName.includes(':stack/') ? command.input.StackName.split(':stack/')[1].split('/')[0] : command.input.StackName;
    const snapshot = snapshots[name];
    if (command.constructor.name === 'DescribeStacksCommand') return { Stacks: [{ StackName: name, StackId: snapshot.stackId,
      StackStatus: snapshot.status, Tags: Object.entries(snapshot.tags).map(([Key, Value]) => ({ Key, Value })),
      Outputs: Object.entries(snapshot.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
    if (command.constructor.name === 'GetTemplateCommand') return { TemplateBody: JSON.stringify(snapshot.template) };
    if (command.constructor.name === 'ListStackResourcesCommand') return { StackResourceSummaries: Object.entries(snapshot.physicalIds)
      .map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId })) };
    throw new Error(`unexpected ${command.constructor.name}`);
  } } as unknown as CloudFormationClient;
  const orgs = { async send(command: any) {
    if (command.constructor.name === 'DescribeOrganizationCommand') return { Organization: { Id: 'o-example', MasterAccountId: '111111111111' } };
    if (command.constructor.name === 'DescribeAccountCommand') return { Account: { State: 'CLOSED', Status: 'ACTIVE' } };
    throw new Error(`unexpected ${command.constructor.name}`);
  } } as unknown as OrganizationsClient;
  const sts = { async send() { return { Account: '111111111111' }; } } as unknown as STSClient;
  const result = await loadLiveInventory({ cfn, orgs, sts, organizationName: 'example-org', homeRegion: 'us-west-2', mode: 'steady' });
  expect(result?.manifest.installation.managementAccountId).toBe('111111111111');
  expect(result?.accountStates?.['666666666666']).toBe('CLOSED');
});

test.each([
  ['222222222222', '111111111111'],
  ['111111111111', undefined],
])('initial discovery refuses caller %s with management identity %s before any CFN reads', async (caller, management) => {
  const calls: string[] = [];
  const cfn = { async send(command: any) { calls.push(command.constructor.name); return { Stacks: [], StackSummaries: [] }; } } as unknown as CloudFormationClient;
  const orgs = { async send() { return { Organization: { Id: 'o-example', MasterAccountId: management } }; } } as unknown as OrganizationsClient;
  const sts = { async send() { return { Account: caller }; } } as unknown as STSClient;
  await expect(loadLiveInventory({ cfn, orgs, sts, organizationName: 'example-org', homeRegion: 'us-west-2', mode: 'bootstrap' }))
    .rejects.toThrow(/management.*account|account.*management/i);
  expect(calls).toEqual([]);
});
