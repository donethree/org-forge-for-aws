import { expect, test, vi } from 'vitest';
import { createReadyChangeSet } from '../lib/bootstrap/change-sets.js';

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
