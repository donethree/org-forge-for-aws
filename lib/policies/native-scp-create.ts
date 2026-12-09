import { CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand,
  type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { describeStackOrNull } from '../bootstrap/ensure-management-stack.js';
import { templateFingerprint } from '../inventory/manifest.js';
import type { PendingScpCreate } from '../inventory/read-inventory.js';

type Client = Pick<CloudFormationClient, 'send'>;
const ownershipTags = (intent: PendingScpCreate) => [{ Key: 'org-forge:installation', Value: intent.installation.installationId }];
const cfnPrefix = ({ installation: { homeRegion, managementAccountId } }: PendingScpCreate) => `arn:aws:cloudformation:${homeRegion}:${managementAccountId}`;

export function scpCreateChangeSetName(intent: PendingScpCreate): string {
  return `org-forge-scp-${templateFingerprint({ Resources: {}, Metadata: { template: intent.template, name: intent.name, tags: ownershipTags(intent) } })}`;
}

/** A review stack is not deployed inventory. Verify only its exact native CREATE intent. */
export async function verifyScpCreateReview(cfn: Client, intent: PendingScpCreate, stackId: string, expectedChangeSetId?: string) {
  const prefix = cfnPrefix(intent);
  const stackPrefix = `${prefix}:stack/${intent.name}/`;
  if (!stackId.startsWith(stackPrefix) || !/^[A-Za-z0-9-]+$/.test(stackId.slice(stackPrefix.length))) throw new Error('foreign SCP CREATE review stack');
  const name = scpCreateChangeSetName(intent);
  const candidate = await cfn.send(new DescribeChangeSetCommand({ StackName: stackId, ChangeSetName: name }));
  const tags = candidate.Tags ?? [];
  const id = candidate.ChangeSetId;
  const changePrefix = `${prefix}:changeSet/${name}/`;
  if (candidate.StackId !== stackId || candidate.ChangeSetName !== name || !id?.startsWith(changePrefix) ||
      !/^[A-Za-z0-9-]+$/.test(id.slice(changePrefix.length)) || (expectedChangeSetId && id !== expectedChangeSetId) ||
      candidate.Status !== 'CREATE_COMPLETE' || candidate.ExecutionStatus !== 'AVAILABLE' ||
      tags.length !== 1 || tags[0].Key !== ownershipTags(intent)[0].Key || tags[0].Value !== intent.installation.installationId) {
    throw new Error('unverified SCP CREATE change set; retry after preparation completes or inspect CloudFormation');
  }
  const coordinates = { StackName: stackId, ChangeSetName: id };
  const original = await cfn.send(new GetTemplateCommand({ ...coordinates, TemplateStage: 'Original' }));
  if (!original.TemplateBody || templateFingerprint(JSON.parse(original.TemplateBody)) !== templateFingerprint(intent.template)) {
    throw new Error('SCP CREATE change-set template does not match the native checkpoint');
  }
  return coordinates;
}

export async function createScpStack(cfn: Client, intent: PendingScpCreate, beforeExecute: () => Promise<void>,
  wait: (state: string, params: Record<string, string>) => Promise<void>): Promise<void> {
  const prior = await describeStackOrNull({ describeStacks: (input) => cfn.send(new DescribeStacksCommand(input)) }, intent.name);
  const name = scpCreateChangeSetName(intent);
  if (prior && (prior.StackName !== intent.name || prior.StackStatus !== 'REVIEW_IN_PROGRESS' || !prior.StackId)) {
    throw new Error('unverified SCP CREATE collision with a native stack');
  }
  let stackId = prior?.StackId;
  let changeSetId: string | undefined;
  if (!stackId) {
    const created = await cfn.send(new CreateChangeSetCommand({ StackName: intent.name, ChangeSetName: name, ClientToken: name,
      ChangeSetType: 'CREATE', TemplateBody: JSON.stringify(intent.template), Tags: ownershipTags(intent) }));
    stackId = created.StackId; changeSetId = created.Id;
    if (!stackId || !changeSetId) throw new Error('incomplete SCP CREATE change-set identity');
  }
  await wait('ChangeSetCreateComplete', { StackName: stackId, ChangeSetName: changeSetId ?? name });
  const verified = await verifyScpCreateReview(cfn, intent, stackId, changeSetId);
  await beforeExecute();
  await cfn.send(new ExecuteChangeSetCommand({ ...verified, ClientRequestToken: name }));
  await wait('StackCreateComplete', { StackName: verified.StackName });
}
