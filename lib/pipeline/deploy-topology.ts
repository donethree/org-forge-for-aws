import { describeStackOrNull, type CfnClient } from '../bootstrap/ensure-management-stack.js';

export interface DeployTemplateInput {
  stackName: string;
  templateBody: string;
}

const noChange = (error: unknown) => /no updates are to be performed/i.test((error as Error)?.message ?? '');

/** Generic create-or-update change-set deploy with no-op and recovery semantics. */
export async function deployTemplate(cfn: CfnClient, input: DeployTemplateInput): Promise<Record<string, string>> {
  const { stackName, templateBody } = input;
  const existing = await describeStackOrNull(cfn, stackName);
  const outputsOf = (stack: { Outputs?: { OutputKey?: string; OutputValue?: string }[] }) =>
    Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
  if (!existing) {
    const changeSetName = `org-forge-${Date.now()}`;
    await cfn.createChangeSet({ StackName: stackName, ChangeSetName: changeSetName, ChangeSetType: 'CREATE', TemplateBody: templateBody, Capabilities: ['CAPABILITY_NAMED_IAM'] });
    await cfn.executeChangeSet({ StackName: stackName, ChangeSetName: changeSetName });
    await cfn.waitFor('StackCreateComplete', { StackName: stackName });
    const created = await describeStackOrNull(cfn, stackName);
    if (!created) throw new Error(`stack ${stackName} vanished after create: recovery: inspect CloudFormation before retrying`);
    return outputsOf(created);
  }
  const status = existing.StackStatus ?? '';
  if (/ROLLBACK|FAILED|REVIEW_IN_PROGRESS/.test(status)) {
    throw new Error(`stack ${stackName} is in ${status}: recovery: inspect CloudFormation events — bootstrap refuses to recreate resources blindly`);
  }
  const changeSetName = `org-forge-${Date.now()}`;
  try {
    await cfn.createChangeSet({ StackName: stackName, ChangeSetName: changeSetName, ChangeSetType: 'UPDATE', TemplateBody: templateBody, Capabilities: ['CAPABILITY_NAMED_IAM'] });
  } catch (error) {
    if (noChange(error)) return outputsOf(existing);
    throw error;
  }
  try {
    await cfn.executeChangeSet({ StackName: stackName, ChangeSetName: changeSetName });
  } catch (error) {
    if (noChange(error)) return outputsOf(existing);
    throw error;
  }
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
  const updated = await describeStackOrNull(cfn, stackName);
  if (!updated) throw new Error(`stack ${stackName} vanished after update: recovery: inspect CloudFormation before retrying`);
  return outputsOf(updated);
}

/** Deploy topology stacks strictly sequentially; abort on first failure. */
export async function deployTopology(
  deps: { cfn: CfnClient; deploy: (stackName: string, templateBody: string) => Promise<Record<string, string>> },
  input: { stacks: { stackName: string; templateBody: string }[] },
): Promise<Record<string, Record<string, string>>> {
  const outputs: Record<string, Record<string, string>> = {};
  for (const stack of input.stacks) {
    outputs[stack.stackName] = await deps.deploy(stack.stackName, stack.templateBody);
  }
  return outputs;
}
