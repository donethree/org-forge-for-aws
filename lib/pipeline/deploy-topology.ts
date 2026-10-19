import { describeStackOrNull, type CfnClient } from '../bootstrap/ensure-management-stack.js';
import { createReadyChangeSet } from '../bootstrap/change-sets.js';

export interface DeployTemplateInput {
  stackName: string;
  templateBody: string;
  tags?: Record<string, string>;
}

/** Generic create-or-update change-set deploy with no-op and recovery semantics. */
export async function deployTemplate(cfn: CfnClient, input: DeployTemplateInput): Promise<Record<string, string>> {
  const { stackName, templateBody } = input;
  const existing = await describeStackOrNull(cfn, stackName);
  const outputsOf = (stack: { Outputs?: { OutputKey?: string; OutputValue?: string }[] }) =>
    Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
  if (!existing) {
    await createReadyChangeSet(cfn, { stackName, changeSetType: 'CREATE', templateBody, tags: input.tags });
    await cfn.waitFor('StackCreateComplete', { StackName: stackName });
    const created = await describeStackOrNull(cfn, stackName);
    if (!created) throw new Error(`stack ${stackName} vanished after create: recovery: inspect CloudFormation before retrying`);
    return outputsOf(created);
  }
  const status = existing.StackStatus ?? '';
  if (/ROLLBACK|FAILED|REVIEW_IN_PROGRESS/.test(status)) {
    throw new Error(`stack ${stackName} is in ${status}: recovery: inspect CloudFormation events — bootstrap refuses to recreate resources blindly`);
  }
  if (await createReadyChangeSet(cfn, { stackName, changeSetType: 'UPDATE', templateBody, tags: input.tags }) === 'no-changes') return outputsOf(existing);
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
