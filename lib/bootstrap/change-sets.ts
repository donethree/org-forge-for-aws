import { randomUUID } from 'node:crypto';
import { CloudFormationClient, DescribeChangeSetCommand, waitUntilChangeSetCreateComplete, waitUntilStackCreateComplete, waitUntilStackUpdateComplete, waitUntilStackDeleteComplete } from '@aws-sdk/client-cloudformation';
import type { CfnClient } from './ensure-management-stack.js';

export function isEmptyChangeSetMessage(message: string): boolean {
  return /no updates are to be performed|didn't contain changes|did not contain changes|no changes to deploy/i.test(message);
}

export async function waitForCloudFormation(client: CloudFormationClient, state: string, params: Record<string, unknown>): Promise<void> {
  const stack = { StackName: String(params.StackName) };
  if (state === 'ChangeSetCreateComplete') {
    const changeSet = { ...stack, ChangeSetName: String(params.ChangeSetName) };
    try {
      await waitUntilChangeSetCreateComplete({ client, maxWaitTime: 1800 }, changeSet);
    } catch (error) {
      const result = await client.send(new DescribeChangeSetCommand(changeSet));
      throw new Error(`${result.Status}: ${result.StatusReason ?? 'change set did not become ready'}`, { cause: error });
    }
    return;
  }
  if (!['StackCreateComplete', 'StackUpdateComplete', 'StackDeleteComplete'].includes(state)) throw new Error(`unknown native CloudFormation waiter state ${state}`);
  const waiter = state === 'StackCreateComplete' ? waitUntilStackCreateComplete : state === 'StackDeleteComplete' ? waitUntilStackDeleteComplete : waitUntilStackUpdateComplete;
  await waiter({ client, maxWaitTime: 1800 }, stack);
}

/** The waitFor adapter must await the SDK change-set waiter and expose its StatusReason on failure. */
export async function createReadyChangeSet(
  cfn: CfnClient,
  input: { stackName: string; changeSetType: 'CREATE' | 'UPDATE'; templateBody: string; tags?: Record<string, string> },
): Promise<'created' | 'no-changes'> {
  const params = { StackName: input.stackName, ChangeSetName: `org-forge-${randomUUID()}` };
  try {
    await cfn.createChangeSet({ ...params, ChangeSetType: input.changeSetType, TemplateBody: input.templateBody, Capabilities: ['CAPABILITY_NAMED_IAM'],
      ...(input.tags ? { Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })) } : {}),
    });
    await cfn.waitFor('ChangeSetCreateComplete', params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (input.changeSetType === 'UPDATE' && isEmptyChangeSetMessage(message)) return 'no-changes';
    throw new Error(`change set for ${input.stackName} failed: ${message}; recovery: inspect CloudFormation events before retrying`, { cause: error });
  }
  await cfn.executeChangeSet(params);
  return 'created';
}
