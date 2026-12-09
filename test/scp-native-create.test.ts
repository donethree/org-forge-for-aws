import { CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand, type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { expect, test, vi } from 'vitest';
import { createScpStack, scpCreateChangeSetName, verifyScpCreateReview } from '../lib/policies/native-scp-create.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import { scpFixture } from './fixtures/scp-evidence.js';

const { installation } = scpFixture();
const template = { Resources: { Policy: { Type: 'AWS::Organizations::Policy' } } };
const intent = { name: 'OrgForgePoliciesStack', installation, template };
const stackId = `arn:aws:cloudformation:us-west-2:111111111111:stack/${intent.name}/review-uuid`;
const changeSetId = `arn:aws:cloudformation:us-west-2:111111111111:changeSet/${scpCreateChangeSetName(intent)}/change-uuid`;
const tags = [{ Key: 'org-forge:installation', Value: installation.installationId }];

function cfnFixture({ ready = true, body = template, changeTags = tags } = {}) {
  let reviewing = ready;
  const calls: string[] = [];
  const send = vi.fn(async (command: { input: Record<string, unknown> }) => {
    if (command instanceof DescribeStacksCommand) return { Stacks: reviewing ? [{ StackId: stackId, StackName: intent.name, StackStatus: 'REVIEW_IN_PROGRESS' }] : [] };
    if (command instanceof CreateChangeSetCommand) {
      reviewing = true;
      calls.push('create');
      return { StackId: stackId, Id: changeSetId };
    }
    if (command instanceof DescribeChangeSetCommand) return { StackId: stackId, ChangeSetId: changeSetId, ChangeSetName: scpCreateChangeSetName(intent),
      Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE', Tags: changeTags };
    if (command instanceof GetTemplateCommand) {
      if (command.input.ChangeSetName !== changeSetId) throw new Error('review stack has no deployed template');
      return { TemplateBody: JSON.stringify(body) };
    }
    if (command instanceof ExecuteChangeSetCommand) { calls.push('execute'); expect(command.input).toMatchObject({ StackName: stackId, ChangeSetName: changeSetId }); return {}; }
    throw new Error('unexpected command');
  });
  return { cfn: { send } as unknown as CloudFormationClient, calls };
}

test('a known REVIEW_IN_PROGRESS stack can be read and resumed without another CREATE', async () => {
  const { cfn, calls } = cfnFixture();
  const inventory = createInventoryReader(cfn, (pending, id) => verifyScpCreateReview(cfn, pending, id).then(() => undefined));
  await expect(inventory.readStack(intent.name, intent)).resolves.toBeNull();
  await expect(inventory.readStack(intent.name)).rejects.toThrow();
  await createScpStack(cfn, intent, async () => { calls.push('verified live'); }, async () => {});
  expect(calls).toEqual(['verified live', 'execute']);
});

test('a matching fresh CREATE cannot execute after the final evidence check fails', async () => {
  const { cfn, calls } = cfnFixture({ ready: false });
  await expect(createScpStack(cfn, intent, async () => { throw new Error('checkpoint changed'); }, async () => {})).rejects.toThrow('checkpoint changed');
  expect(calls).toEqual(['create']);
});

test.each([{ body: { Resources: {} } }, { changeTags: [{ Key: 'org-forge:installation', Value: 'foreign' }] }])(
  'rejects wrong native CREATE body or ownership before execution (%#)', async (override) => {
    const { cfn, calls } = cfnFixture(override as never);
    await expect(createScpStack(cfn, intent, async () => {}, async () => {})).rejects.toThrow(/SCP CREATE/);
    expect(calls).toEqual([]);
  },
);
