import { expect, test, vi } from 'vitest';
import { createReadyChangeSet, waitForCloudFormation } from '../lib/bootstrap/change-sets.js';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';

function fake(reason?: string) {
  const order: string[] = [];
  return {
    order,
    describeStacks: vi.fn(),
    createChangeSet: vi.fn(async () => { order.push('create'); }),
    waitFor: vi.fn(async () => { order.push('ready'); if (reason) throw new Error(reason); }),
    executeChangeSet: vi.fn(async () => { order.push('execute'); }),
  };
}
const input = { stackName: 'OrgForgeTest', changeSetType: 'UPDATE' as const, templateBody: '{}' };

test('executes only after the readiness waiter completes', async () => {
  const cfn = fake();
  expect(await createReadyChangeSet(cfn, input)).toBe('created');
  expect(cfn.order).toEqual(['create', 'ready', 'execute']);
  expect(cfn.waitFor).toHaveBeenCalledWith('ChangeSetCreateComplete', expect.objectContaining({ StackName: input.stackName }));
});
test('empty update is a no-op without execution', async () => {
  const cfn = fake("The submitted information didn't contain changes. Submit different information.");
  expect(await createReadyChangeSet(cfn, input)).toBe('no-changes');
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});
test('failed validation never executes and has a recovery pointer', async () => {
  const cfn = fake('resource already exists');
  await expect(createReadyChangeSet(cfn, input)).rejects.toThrow(/recovery.*CloudFormation/i);
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('the default deletion waiter reads DescribeStacks and succeeds only on the SDK absent-stack result', async () => {
  const calls: { name: string; input: unknown }[] = [];
  const client = { async send(command: any) {
    calls.push({ name: command.constructor.name, input: command.input });
    throw Object.assign(new Error('Stack with id Assignments does not exist'), { name: 'ValidationError' });
  } } as unknown as CloudFormationClient;
  await waitForCloudFormation(client, 'StackDeleteComplete', { StackName: 'Assignments' });
  expect(calls).toEqual([{ name: 'DescribeStacksCommand', input: { StackName: 'Assignments' } }]);
  await expect(waitForCloudFormation(client, 'TypoComplete', { StackName: 'Assignments' })).rejects.toThrow(/unknown/);
  expect(calls).toHaveLength(1);
});
