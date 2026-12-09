import { describeStackOrNull, type CfnClient } from '../bootstrap/ensure-management-stack.js';
import { createReadyChangeSet } from '../bootstrap/change-sets.js';
import { validateDeploymentOwnership, type DeploymentOwnership } from './deployment-ownership.js';

export interface DeployTemplateInput {
  stackName: string;
  templateBody: string;
  tags?: Record<string, string>;
  ownership: DeploymentOwnership;
  /** Optional in-place UPDATE safety proof; normal inventory deployments are unchanged. */
  guardUpdate?: Parameters<typeof createReadyChangeSet>[1]['guard'];
  beforeUpdate?: () => Promise<void>;
}

/** Generic create-or-update change-set deploy with no-op and recovery semantics. */
export async function deployTemplate(cfn: CfnClient, input: DeployTemplateInput): Promise<Record<string, string>> {
  const { stackName, templateBody } = input;
  let template: { Resources?: unknown; Outputs?: object };
  try { template = JSON.parse(templateBody); } catch (error) { throw new Error('invalid native JSON template', { cause: error }); }
  if (!template.Resources || typeof template.Resources !== 'object' || Array.isArray(template.Resources) || Object.keys(template.Resources).length === 0) {
    throw new Error('empty native template is not a cleanup operation: use explicit lifecycle actions');
  }
  if (Buffer.byteLength(templateBody, 'utf8') > 51_200 || Object.keys(template.Resources).length > 500 || Object.keys(template.Outputs ?? {}).length > 200) {
    throw new Error('native template capacity limit exceeded');
  }
  const existing = await describeStackOrNull(cfn, stackName);
  validateDeploymentOwnership(existing, stackName, input.ownership);
  const tags = { ...input.tags, 'org-forge:installation': input.ownership.installationId };
  if (input.tags?.['org-forge:installation'] && input.tags['org-forge:installation'] !== input.ownership.installationId) throw new Error('deployment tags disagree with ownership');
  const outputsOf = (stack: { Outputs?: { OutputKey?: string; OutputValue?: string }[] }) =>
    Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
  if (!existing) {
    await createReadyChangeSet(cfn, { stackName, changeSetType: 'CREATE', templateBody, tags });
    await cfn.waitFor('StackCreateComplete', { StackName: stackName });
    const created = await describeStackOrNull(cfn, stackName);
    if (!created) throw new Error(`stack ${stackName} vanished after create: recovery: inspect CloudFormation before retrying`);
    validateDeploymentOwnership(created, stackName, { ...input.ownership, expectedStackId: created.StackId ?? '' });
    return outputsOf(created);
  }
  const status = existing.StackStatus ?? '';
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(status)) {
    throw new Error(`stack ${stackName} is in ${status}: recovery: inspect CloudFormation events — bootstrap refuses to recreate resources blindly`);
  }
  const nativeId = existing.StackId!;
  if (await createReadyChangeSet(cfn, { stackName: nativeId, changeSetType: 'UPDATE', templateBody, tags, guard: input.guardUpdate,
    beforeExecute: input.beforeUpdate }) === 'no-changes') return outputsOf(existing);
  await cfn.waitFor('StackUpdateComplete', { StackName: nativeId });
  const updated = await describeStackOrNull(cfn, nativeId);
  if (!updated) throw new Error(`stack ${stackName} vanished after update: recovery: inspect CloudFormation before retrying`);
  validateDeploymentOwnership(updated, stackName, input.ownership);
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
