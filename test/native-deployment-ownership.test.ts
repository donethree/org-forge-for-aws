import { expect, test, vi } from 'vitest';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';

const installationId = 'org-forge:111111111111:o-example';
const stackId = 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeBillingStack/original';
const ownership = { installationId, accountId: '111111111111', region: 'us-west-2', expectedStackId: stackId };
const templateBody = JSON.stringify({ Resources: { Budget: { Type: 'AWS::Budgets::Budget' } } });
const stack = () => ({ StackName: 'OrgForgeBillingStack', StackId: stackId, StackStatus: 'UPDATE_COMPLETE',
  Tags: [{ Key: 'org-forge:installation', Value: installationId }], Outputs: [] });
function fake(native: ReturnType<typeof stack> | null) {
  return { describeStacks: vi.fn(async () => ({ Stacks: native ? [native] : [] })),
    createChangeSet: vi.fn(async () => ({})), executeChangeSet: vi.fn(async () => ({})), waitFor: vi.fn(async () => ({})) };
}

test.each(['foreign-tag', 'missing-tag', 'wrong-account', 'wrong-region', 'replacement-id', 'new-collision'])('refuses %s before a change set', async (damage) => {
  const native = stack();
  if (damage === 'foreign-tag') native.Tags[0].Value = 'foreign';
  if (damage === 'missing-tag') native.Tags = [];
  if (damage === 'wrong-account') native.StackId = stackId.replace('111111111111', '999999999999');
  if (damage === 'wrong-region') native.StackId = stackId.replace('us-west-2', 'us-east-1');
  if (damage === 'replacement-id') native.StackId = stackId.replace('/original', '/replacement');
  const cfn = fake(native);
  await expect(deployTemplate(cfn, { stackName: 'OrgForgeBillingStack', templateBody,
    ownership: { ...ownership, expectedStackId: damage === 'new-collision' ? null : stackId } })).rejects.toThrow(/ownership|collision|identity/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('never recreates a missing established stack', async () => {
  const cfn = fake(null);
  await expect(deployTemplate(cfn, { stackName: 'OrgForgeBillingStack', templateBody, ownership })).rejects.toThrow(/missing.*owned|recovery/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
});

test('owned update is bound to the verified stack ID and installation tag', async () => {
  const cfn = fake(stack());
  await deployTemplate(cfn, { stackName: 'OrgForgeBillingStack', templateBody, ownership });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ StackName: stackId, ChangeSetType: 'UPDATE',
    Tags: [{ Key: 'org-forge:installation', Value: installationId }] }));
  expect(cfn.executeChangeSet).toHaveBeenCalledWith(expect.objectContaining({ StackName: stackId }));
});

test('new creation stays CREATE and rereads owned identity after success', async () => {
  const cfn = fake(null);
  cfn.describeStacks.mockResolvedValueOnce({ Stacks: [] }).mockResolvedValueOnce({ Stacks: [stack()] });
  await deployTemplate(cfn, { stackName: 'OrgForgeBillingStack', templateBody, ownership: { ...ownership, expectedStackId: null } });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetType: 'CREATE' }));
});

test('omitting the ownership contract is not an unchecked legacy deployment path', async () => {
  const cfn = fake(stack());
  await expect(deployTemplate(cfn, { stackName: 'OrgForgeBillingStack', templateBody } as any)).rejects.toThrow(/ownership/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
});
