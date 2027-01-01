import { randomUUID } from 'node:crypto';
import { CloudFormationClient, DescribeChangeSetCommand, waitUntilChangeSetCreateComplete, waitUntilStackCreateComplete, waitUntilStackUpdateComplete, waitUntilStackDeleteComplete } from '@aws-sdk/client-cloudformation';
import type { CfnClient } from './ensure-management-stack.js';
import type { ResourceChange } from '@aws-sdk/client-cloudformation';

type ChangeGuard = (changes: readonly ResourceChange[]) => void;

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
  input: { stackName: string; changeSetType: 'CREATE' | 'UPDATE'; templateBody: string; tags?: Record<string, string>; guard?: ChangeGuard;
    beforeExecute?: () => Promise<void>;
    pinCreate?: (created: { StackId?: string; Id?: string } | undefined, name: string) => { StackName: string; ChangeSetName: string; ClientRequestToken: string } },
): Promise<'created' | 'no-changes'> {
  const params = { StackName: input.stackName, ChangeSetName: `org-forge-${randomUUID()}` };
  if (input.guard && (input.changeSetType !== 'UPDATE' || !cfn.describeChangeSet || !/^arn:aws:cloudformation:[^:]+:\d{12}:stack\//.test(input.stackName))) {
    throw new Error('guarded change set requires a native stack ARN and a paginated change-set reader');
  }
  let changeSetId: unknown;
  let pinnedCreate: ReturnType<NonNullable<typeof input.pinCreate>> | undefined;
  if (input.pinCreate && input.changeSetType !== 'CREATE') throw new Error('native CREATE pin is only supported for CREATE');
  try {
    const created = await cfn.createChangeSet({ ...params, ChangeSetType: input.changeSetType, TemplateBody: input.templateBody, Capabilities: ['CAPABILITY_NAMED_IAM'],
      ...(input.tags ? { Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })) } : {}),
    }) as { StackId?: string; Id?: string } | undefined;
    changeSetId = created?.Id;
    pinnedCreate = input.pinCreate?.(created, params.ChangeSetName);
    await cfn.waitFor('ChangeSetCreateComplete', pinnedCreate ? { StackName: pinnedCreate.StackName, ChangeSetName: pinnedCreate.ChangeSetName } : params);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (input.changeSetType === 'UPDATE' && isEmptyChangeSetMessage(message)) {
      if (input.guard) throw new Error('guarded change set has no changes; prove live removal before continuing', { cause: error });
      return 'no-changes';
    }
    throw new Error(`change set for ${input.stackName} failed: ${message}; recovery: inspect CloudFormation events before retrying`, { cause: error });
  }
  if (input.guard) {
    if (typeof changeSetId !== 'string' || !changeSetId.startsWith(`${input.stackName.split(':stack/')[0]}:changeSet/`)) {
      throw new Error('guarded change set is missing its native ARN');
    }
    const pinned = { StackName: input.stackName, ChangeSetName: changeSetId };
    const all: ResourceChange[] = []; const seen = new Set<string>(); let NextToken: string | undefined;
    do {
      const page = await cfn.describeChangeSet!({ ...pinned, NextToken, IncludePropertyValues: true });
      if (page.StackId !== input.stackName || page.ChangeSetId !== changeSetId || page.Status !== 'CREATE_COMPLETE' || page.ExecutionStatus !== 'AVAILABLE') {
        throw new Error('guarded change set identity or execution state drifted; no changes executed');
      }
      if (!Array.isArray(page.Changes)) throw new Error('incomplete change-set page; no changes executed');
      for (const item of page.Changes) {
        if (item.Type !== 'Resource' || !item.ResourceChange) throw new Error('unrecognized resource change; no changes executed');
        all.push(item.ResourceChange);
      }
      NextToken = page.NextToken;
      if (NextToken && seen.has(NextToken)) throw new Error('incomplete change-set pagination; no changes executed');
      if (NextToken) seen.add(NextToken);
    } while (NextToken);
    input.guard(all);
    await input.beforeExecute?.();
    await cfn.executeChangeSet(pinned);
    return 'created';
  }
  await input.beforeExecute?.();
  await cfn.executeChangeSet(pinnedCreate ?? params);
  return 'created';
}
