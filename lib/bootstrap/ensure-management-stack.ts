import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { runCommand } from './run-command.js';
import type { OrganizationConfig } from '../config/schema.js';
import { createReadyChangeSet } from './change-sets.js';
import { initialManifest, manifestTemplate } from '../inventory/manifest.js';
import { parseInventoryManifest, type CfnTemplate, type InstallationIdentity } from '../inventory/types.js';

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
  getTemplate?(params: { StackName: string }): Promise<{ TemplateBody?: string }>;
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
  installation?: InstallationIdentity;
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
  await run('pnpm', ['synth', stackName, '-c', 'orgForgeBootstrap=true'], {});
  let templateBody = readTemplate(synthDir);

  const existing = await describeStackOrNull(cfn, stackName);
  if (!existing) {
    const fresh = JSON.parse(templateBody) as CfnTemplate;
    const stamped = input.installation
      ? JSON.stringify(manifestTemplate(fresh, initialManifest(input.installation, fresh))) : templateBody;
    await createReadyChangeSet(cfn, { stackName, changeSetType: 'CREATE', templateBody: stamped,
      ...(input.installation ? { tags: { 'org-forge:installation': input.installation.installationId } } : {}),
    });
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
  if (input.installation) {
    if (!cfn.getTemplate) throw new Error('native bootstrap update requires reading the deployed template');
    const original = await cfn.getTemplate({ StackName: stackName });
    if (!original.TemplateBody) throw new Error('native bootstrap template is unavailable');
    const deployed = JSON.parse(original.TemplateBody) as CfnTemplate;
    const manifest = parseInventoryManifest(deployed.Metadata?.OrgForgeInventory);
    if (Object.entries(input.installation).some(([key, value]) => manifest.installation[key as keyof InstallationIdentity] !== value)) {
      throw new Error('bootstrap installation identity mismatch');
    }
    const fresh = JSON.parse(templateBody) as CfnTemplate;
    const roleOf = (template: CfnTemplate) => Object.values(template.Resources).filter((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeDeploymentRole');
    const [oldRole] = roleOf(deployed); const [newRole] = roleOf(fresh);
    if (roleOf(deployed).length !== 1 || roleOf(fresh).length !== 1 || !oldRole.Properties?.AssumeRolePolicyDocument || !newRole.Properties) {
      throw new Error('cannot preserve native deployment-role trust');
    }
    newRole.Properties.AssumeRolePolicyDocument = structuredClone(oldRole.Properties.AssumeRolePolicyDocument);
    fresh.Metadata = { ...deployed.Metadata, ...fresh.Metadata };
    templateBody = JSON.stringify(manifestTemplate(fresh, manifest));
  }
  if (await createReadyChangeSet(cfn, { stackName, changeSetType: 'UPDATE', templateBody }) === 'no-changes') return toIds(existing);
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
  const updated = await describeStackOrNull(cfn, stackName);
  if (!updated) throw new Error(`stack ${stackName} vanished after update: recovery: inspect CloudFormation before retrying`);
  return toIds(updated);
}

/** Narrow the deployment-role trust to the exact pipeline role (late binding, replaces root). */
export function buildDeploymentTrustTemplate(templateJson: string, codeBuildRoleArn: string): string {
  const template = JSON.parse(templateJson) as {
    Resources?: Record<string, { Type?: string; Properties?: { RoleName?: string; AssumeRolePolicyDocument?: { Statement: { Principal?: { AWS?: unknown } }[] } } }>;
  };
  const candidates = Object.values(template.Resources ?? {}).filter(
    (resource) => resource.Type === 'AWS::IAM::Role' && resource.Properties?.RoleName === 'OrgForgeDeploymentRole',
  );
  if (candidates.length !== 1) throw new Error('template has no OrgForgeDeploymentRole trust to narrow');
  const principal = candidates[0].Properties?.AssumeRolePolicyDocument?.Statement?.[0]?.Principal;
  if (!principal) throw new Error('template has no OrgForgeDeploymentRole trust to narrow');
  (principal as { AWS?: unknown }).AWS = [codeBuildRoleArn];
  return JSON.stringify(template);
}

export async function ensureDeploymentTrust(
  cfn: CfnClient,
  stackName: string,
  codeBuildRoleArn: string,
  opts: { synthDir?: string } = {},
): Promise<void> {
  const current = cfn.getTemplate ? (await cfn.getTemplate({ StackName: stackName })).TemplateBody : readTemplate(opts.synthDir ?? 'cdk.out');
  if (!current) throw new Error('cannot narrow trust without the current native template');
  const narrowed = buildDeploymentTrustTemplate(current, codeBuildRoleArn);
  if (await createReadyChangeSet(cfn, { stackName, changeSetType: 'UPDATE', templateBody: narrowed }) === 'no-changes') return;
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
}
