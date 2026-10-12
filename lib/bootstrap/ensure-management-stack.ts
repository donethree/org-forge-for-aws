import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { runCommand } from './run-command.js';
import type { OrganizationConfig } from '../config/schema.js';

export interface StackOutput {
  OutputKey?: string;
  OutputValue?: string;
}
export interface StackSummary {
  StackName?: string;
  StackStatus?: string;
  Outputs?: StackOutput[];
}
export interface CfnClient {
  describeStacks(params: { StackName: string }): Promise<{ Stacks?: StackSummary[] }>;
  createChangeSet(params: Record<string, unknown>): Promise<unknown>;
  executeChangeSet(params: Record<string, unknown>): Promise<unknown>;
  waitFor(state: string, params: Record<string, unknown>): Promise<unknown>;
}

export interface EnsureStackDeps {
  cfn: CfnClient;
  run: typeof runCommand;
  synthDir?: string;
}
export interface EnsureStackInput {
  config: OrganizationConfig;
  rootId: string;
  stackName?: string;
}
export interface FoundationIds {
  ouIds: { infrastructure: string; applications: string };
  accountIds: { orgInfra: string; source: string };
}

const TEMPLATE_FILE = 'OrgForgeBootstrapStack.template.json';

/** Describe-or-absent: real CloudFormation throws ValidationError for missing stacks. */
export async function describeStackOrNull(
  cfn: Pick<CfnClient, 'describeStacks'>,
  stackName: string,
): Promise<StackSummary | null> {
  try {
    const { Stacks = [] } = await cfn.describeStacks({ StackName: stackName });
    return Stacks[0] ?? null;
  } catch (error) {
    if ((error as { name?: string })?.name === 'ValidationError' && /does not exist/i.test((error as Error)?.message ?? '')) {
      return null;
    }
    throw error;
  }
}

function readTemplate(synthDir: string): string {
  return readFileSync(join(synthDir, TEMPLATE_FILE), 'utf8');
}

function outputMap(stack: StackSummary): Map<string, string> {
  return new Map((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? '']));
}

function toIds(stack: StackSummary): FoundationIds {
  const outputs = outputMap(stack);
  const required = ['OrgInfraAccountId', 'SourceAccountId', 'InfrastructureOuId', 'ApplicationsOuId'];
  for (const key of required) {
    if (!outputs.get(key)) throw new Error(`management stack is missing output ${key}: recovery: inspect the stack in CloudFormation before retrying`);
  }
  return {
    ouIds: { infrastructure: outputs.get('InfrastructureOuId')!, applications: outputs.get('ApplicationsOuId')! },
    accountIds: { orgInfra: outputs.get('OrgInfraAccountId')!, source: outputs.get('SourceAccountId')! },
  };
}

/**
 * Resumable asset-free management deploy. Reads live stack state first;
 * stuck/failed states fail with a recovery pointer instead of guessing.
 */
export async function ensureManagementStack(deps: EnsureStackDeps, input: EnsureStackInput): Promise<FoundationIds> {
  const { cfn, run, synthDir = 'cdk.out' } = deps;
  const stackName = input.stackName ?? 'OrgForgeBootstrapStack';
  await run('pnpm', ['synth', stackName], {});
  const templateBody = readTemplate(synthDir);

  const existing = await describeStackOrNull(cfn, stackName);
  if (!existing) {
    const changeSetName = `org-forge-${Date.now()}`;
    await cfn.createChangeSet({
      StackName: stackName,
      ChangeSetName: changeSetName,
      ChangeSetType: 'CREATE',
      TemplateBody: templateBody,
      Capabilities: ['CAPABILITY_NAMED_IAM'],
    });
    await cfn.executeChangeSet({ StackName: stackName, ChangeSetName: changeSetName });
    await cfn.waitFor('StackCreateComplete', { StackName: stackName });
    const created = await describeStackOrNull(cfn, stackName);
    if (!created) throw new Error(`stack ${stackName} vanished after create: recovery: inspect CloudFormation before retrying`);
    return toIds(created);
  }

  const status = existing.StackStatus ?? '';
  if (/ROLLBACK|FAILED|REVIEW_IN_PROGRESS/.test(status)) {
    throw new Error(
      `management stack is in ${status}: recovery: inspect CloudFormation events, import or delete the failed stack manually — bootstrap refuses to recreate accounts blindly`,
    );
  }
  let changeSetName = `org-forge-${Date.now()}`;
  const noChange = (error: unknown) => /no updates are to be performed/i.test((error as Error)?.message ?? '');
  try {
    await cfn.createChangeSet({
      StackName: stackName,
      ChangeSetName: changeSetName,
      ChangeSetType: 'UPDATE',
      TemplateBody: templateBody,
      Capabilities: ['CAPABILITY_NAMED_IAM'],
    });
  } catch (error) {
    if (noChange(error)) {
      return toIds(existing);
    }
    throw error;
  }
  try {
    await cfn.executeChangeSet({ StackName: stackName, ChangeSetName: changeSetName });
  } catch (error) {
    // CloudFormation may report an empty change set asynchronously at execute time.
    if (noChange(error)) {
      return toIds(existing);
    }
    throw error;
  }
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
  const updated = await describeStackOrNull(cfn, stackName);
  if (!updated) throw new Error(`stack ${stackName} vanished after update: recovery: inspect CloudFormation before retrying`);
  return toIds(updated);
}

/** Narrow the deployment-role trust to the exact pipeline role (late binding). */
export function buildDeploymentTrustTemplate(templateJson: string, codeBuildRoleArn: string): string {
  const template = JSON.parse(templateJson) as { Resources: Record<string, { Type: string; Properties?: { AssumeRolePolicyDocument?: { Statement: { Principal?: { AWS?: unknown } }[] } } }> };
  const role = template.Resources['OrgForgeDeploymentRole'];
  const principal = role?.Properties?.AssumeRolePolicyDocument?.Statement?.[0]?.Principal;
  if (!principal) throw new Error('template has no OrgForgeDeploymentRole trust to narrow');
  const current = (principal as { AWS?: unknown }).AWS;
  (principal as { AWS?: unknown }).AWS = [current, codeBuildRoleArn];
  return JSON.stringify(template);
}

export async function ensureDeploymentTrust(
  cfn: CfnClient,
  stackName: string,
  codeBuildRoleArn: string,
  opts: { synthDir?: string } = {},
): Promise<void> {
  const narrowed = buildDeploymentTrustTemplate(readTemplate(opts.synthDir ?? 'cdk.out'), codeBuildRoleArn);
  const changeSetName = `org-forge-trust-${Date.now()}`;
  await cfn.createChangeSet({
    StackName: stackName,
    ChangeSetName: changeSetName,
    ChangeSetType: 'UPDATE',
    TemplateBody: narrowed,
    Capabilities: ['CAPABILITY_NAMED_IAM'],
  });
  await cfn.executeChangeSet({ StackName: stackName, ChangeSetName: changeSetName });
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
}
