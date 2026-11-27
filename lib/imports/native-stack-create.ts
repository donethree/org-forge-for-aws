import {
  CreateChangeSetCommand, DescribeChangeSetCommand, ExecuteChangeSetCommand, GetTemplateCommand, type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { templateFingerprint } from '../inventory/manifest.js';
import type { CfnTemplate } from '../inventory/types.js';

/** A CREATE review stack is not owned inventory. Recover only its exact intended change set. */
export async function createImportStack(cfn: CloudFormationClient, input: {
  stackName: string; accountId: string; region: string; pendingStackId?: string; template: CfnTemplate; tags: Record<string, string>;
}, wait: (state: string, params: Record<string, string>) => Promise<void>): Promise<void> {
  const ChangeSetName = `org-forge-import-${templateFingerprint({ Resources: {}, Metadata: { desired: input.template, tags: input.tags } })}`;
  const StackName = input.pendingStackId ?? input.stackName;
  const coordinates = { StackName, ChangeSetName };
  if (!input.pendingStackId) {
    await cfn.send(new CreateChangeSetCommand({ ...coordinates, ClientToken: ChangeSetName, ChangeSetType: 'CREATE',
      TemplateBody: JSON.stringify(input.template), Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })),
      Capabilities: ['CAPABILITY_NAMED_IAM'] }));
  }
  await wait('ChangeSetCreateComplete', coordinates);
  const info = await cfn.send(new DescribeChangeSetCommand(coordinates));
  const actual = Object.fromEntries((info.Tags ?? []).map(({ Key, Value }) => [Key ?? '', Value]));
  if (!info.StackId?.startsWith(`arn:aws:cloudformation:${input.region}:${input.accountId}:stack/${input.stackName}/`) ||
      (input.pendingStackId && info.StackId !== input.pendingStackId) || info.ChangeSetName !== ChangeSetName ||
      info.Status !== 'CREATE_COMPLETE' || info.ExecutionStatus !== 'AVAILABLE' ||
      Object.keys(actual).length !== Object.keys(input.tags).length || Object.entries(input.tags).some(([k, v]) => actual[k] !== v)) {
    throw new Error('unexpected pending import change-set ownership; inspect it before retrying');
  }
  const original = await cfn.send(new GetTemplateCommand({ StackName: info.StackId, ChangeSetName, TemplateStage: 'Original' }));
  if (!original.TemplateBody || templateFingerprint(JSON.parse(original.TemplateBody)) !== templateFingerprint(input.template)) {
    throw new Error('pending import change-set template differs; no execution attempted');
  }
  await cfn.send(new ExecuteChangeSetCommand({ StackName: info.StackId, ChangeSetName, ClientRequestToken: ChangeSetName }));
  await wait('StackCreateComplete', { StackName: info.StackId });
}
