import { expect, test, vi } from 'vitest';
import { deployTemplate, deployTopology } from '../lib/pipeline/deploy-topology.js';
const BODY = JSON.stringify({ Resources: { Topic: { Type: 'AWS::SNS::Topic' } } });
const installationId = 'org-forge:111111111111:o-example';
const stackId = 'arn:aws:cloudformation:us-west-2:111111111111:stack/S/native';
const ownership = { installationId, accountId: '111111111111', region: 'us-west-2', expectedStackId: stackId };

function outputsStack(status = 'CREATE_COMPLETE') {
  return {
    StackName: 'S',
    StackId: stackId,
    Tags: [{ Key: 'org-forge:installation', Value: installationId }],
    StackStatus: status,
    Outputs: [{ OutputKey: 'A', OutputValue: '1' }],
  };
}

function cfnFake(scenarios: { describe: unknown; create?: unknown; execute?: unknown }) {
  return {
    describeStacks: vi.fn().mockResolvedValue({ Stacks: scenarios.describe === null ? [] : [scenarios.describe] }),
    createChangeSet: scenarios.create instanceof Error ? vi.fn().mockRejectedValue(scenarios.create) : vi.fn().mockResolvedValue({}),
    executeChangeSet: scenarios.execute instanceof Error ? vi.fn().mockRejectedValue(scenarios.execute) : vi.fn().mockResolvedValue({}),
    waitFor: vi.fn().mockResolvedValue({}),
  };
}

test('creates absent stack and returns outputs', async () => {
  const cfn = cfnFake({ describe: null });
  cfn.describeStacks
    .mockResolvedValueOnce({ Stacks: [] })
    .mockResolvedValueOnce({ Stacks: [outputsStack()] });
  const outputs = await deployTemplate(cfn, { stackName: 'S', templateBody: BODY, ownership: { ...ownership, expectedStackId: null } });
  expect(outputs).toEqual({ A: '1' });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetType: 'CREATE' }));
});

test('native child deployment carries explicit installation ownership tags', async () => {
  const cfn = cfnFake({ describe: null });
  cfn.describeStacks.mockResolvedValueOnce({ Stacks: [] }).mockResolvedValueOnce({ Stacks: [outputsStack()] });
  await deployTemplate(cfn, { stackName: 'S', templateBody: BODY, ownership: { ...ownership, expectedStackId: null }, tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' } });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({
    Tags: [{ Key: 'org-forge:installation', Value: 'org-forge:111111111111:o-example' }],
  }));
});

test('update no-op on empty changes', async () => {
  const empty = Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
  const cfn = cfnFake({ describe: outputsStack() });
  cfn.waitFor.mockRejectedValueOnce(empty);
  const outputs = await deployTemplate(cfn, { stackName: 'S', templateBody: BODY, ownership });
  expect(outputs).toEqual({ A: '1' });
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('failed stack aborts with recovery pointer', async () => {
  const cfn = cfnFake({ describe: outputsStack('ROLLBACK_COMPLETE') });
  await expect(deployTemplate(cfn, { stackName: 'S', templateBody: BODY, ownership })).rejects.toThrow(/recovery/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('no-resource native templates are rejected before even reading a stack', async () => {
  const cfn = cfnFake({ describe: null });
  await expect(deployTemplate(cfn, { stackName: 'S', templateBody: '{"Resources":{}}', ownership })).rejects.toThrow(/empty|resources/i);
  expect(cfn.describeStacks).not.toHaveBeenCalled();
});

test('an in-progress native stack refuses another change set even if its template is readable', async () => {
  const cfn = cfnFake({ describe: outputsStack('UPDATE_IN_PROGRESS') });
  await expect(deployTemplate(cfn, { stackName: 'S', templateBody: BODY, ownership })).rejects.toThrow(/recovery|progress/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
});

test('topology deploys strictly sequentially', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order: string[] = [];
  const deploy = vi.fn().mockImplementation(async (name: string) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push(name);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return {};
  });
  const result = await deployTopology(
    { cfn: cfnFake({ describe: null }), deploy },
    { stacks: [{ stackName: 'A', templateBody: '{}' }, { stackName: 'B', templateBody: '{}' }, { stackName: 'C', templateBody: '{}' }] },
  );
  expect(order).toEqual(['A', 'B', 'C']);
  expect(maxInFlight).toBe(1);
  expect(Object.keys(result)).toEqual(['A', 'B', 'C']);
});

test('topology aborts on first failure', async () => {
  const deploy = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockRejectedValueOnce(new Error('boom'))
    .mockResolvedValueOnce({});
  await expect(
    deployTopology(
      { cfn: cfnFake({ describe: null }), deploy },
      { stacks: [{ stackName: 'A', templateBody: '{}' }, { stackName: 'B', templateBody: '{}' }, { stackName: 'C', templateBody: '{}' }] },
    ),
  ).rejects.toThrow(/boom/);
  expect(deploy).toHaveBeenCalledTimes(2);
});
