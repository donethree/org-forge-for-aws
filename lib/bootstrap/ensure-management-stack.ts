import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { runCommand } from './run-command.js';
import type { OrganizationConfig } from '../config/schema.js';
import { createReadyChangeSet } from './change-sets.js';
import { genesisCreateToken, initialManifest, initialManifestTemplate, manifestTemplate, templateFingerprint, type CreatedOrganization } from '../inventory/manifest.js';
import { isNativeRootStackArn, parseInventoryManifest, type CfnTemplate, type InstallationIdentity } from '../inventory/types.js';
import { buildDeploymentTrustTemplate, deploymentRole, preserveDeploymentTrust, withNativeTrustBinding } from './deployment-trust.js';
import { ensureRootProtection } from './termination-protection.js';
import { CloudFormationServiceException, type DescribeChangeSetCommandInput, type DescribeChangeSetCommandOutput } from '@aws-sdk/client-cloudformation';
export { buildDeploymentTrustTemplate, preserveDeploymentTrust } from './deployment-trust.js';

export interface StackOutput {
  OutputKey?: string;
  OutputValue?: string;
}
export interface StackSummary {
  StackId?: string;
  Tags?: { Key?: string; Value?: string }[];
  StackName?: string;
  StackStatus?: string;
  EnableTerminationProtection?: boolean;
  Outputs?: StackOutput[];
}
export interface CfnClient {
  describeStacks(params: { StackName: string }): Promise<{ Stacks?: StackSummary[] }>;
  createChangeSet(params: Record<string, unknown>): Promise<unknown>;
  executeChangeSet(params: Record<string, unknown>): Promise<unknown>;
  describeChangeSet?(params: DescribeChangeSetCommandInput): Promise<Omit<DescribeChangeSetCommandOutput, '$metadata'>>;
  waitFor(state: string, params: Record<string, unknown>): Promise<unknown>;
  getTemplate?(params: { StackName: string }): Promise<{ TemplateBody?: string }>;
  updateTerminationProtection?(params: { StackName: string; EnableTerminationProtection: boolean }): Promise<unknown>;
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
  createdOrganization?: CreatedOrganization;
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

/** A successful response with zero/multiple rows is not named-stack absence or exact readback. */
async function readNativeRoot(cfn: CfnClient, nameOrArn: string, allowAbsent = false): Promise<StackSummary | null> {
  try {
    const { Stacks } = await cfn.describeStacks({ StackName: nameOrArn });
    if (!Array.isArray(Stacks) || Stacks.length !== 1 || Stacks[0]?.StackName !== 'OrgForgeBootstrapStack' ||
        (nameOrArn !== 'OrgForgeBootstrapStack' && Stacks[0].StackId !== nameOrArn)) {
      throw new Error('native bootstrap root stack identity is unavailable or ambiguous');
    }
    return Stacks[0];
  } catch (error) {
    if (allowAbsent && error instanceof CloudFormationServiceException && error.name === 'ValidationError' && error.$metadata?.httpStatusCode === 400 &&
        error.message === `Stack with id ${nameOrArn} does not exist`) return null;
    throw error;
  }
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

async function protectRoot(cfn: CfnClient, rootArn?: string): Promise<void> {
  const nameOrArn = rootArn ?? 'OrgForgeBootstrapStack';
  await ensureRootProtection({
    async read() {
      const stack = rootArn ? await readNativeRoot(cfn, rootArn) : await describeStackOrNull(cfn, nameOrArn);
      if (!stack || (rootArn && stack.StackStatus !== 'CREATE_COMPLETE') || typeof stack.EnableTerminationProtection !== 'boolean') {
        throw new Error('native root termination protection state is unavailable: inspect CloudFormation before continuing');
      }
      return { stackName: stack.StackName ?? '', status: stack.StackStatus ?? '', enabled: stack.EnableTerminationProtection };
    },
    async enable() {
      if (!cfn.updateTerminationProtection) throw new Error('native root termination protection API wiring is required');
      await cfn.updateTerminationProtection({ StackName: nameOrArn, EnableTerminationProtection: true });
    },
  }, 'OrgForgeBootstrapStack');
}

/**
 * Resumable asset-free management deploy. Reads live stack state first;
 * stuck/failed states fail with a recovery pointer instead of guessing.
 */
export async function ensureManagementStack(deps: EnsureStackDeps, input: EnsureStackInput): Promise<FoundationIds> {
  const { cfn, run, synthDir = 'cdk.out' } = deps;
  const stackName = input.stackName ?? 'OrgForgeBootstrapStack';
  if (stackName !== 'OrgForgeBootstrapStack') throw new Error('bootstrap root stack name must be OrgForgeBootstrapStack');
  await run('pnpm', ['synth', stackName, '-c', 'orgForgeBootstrap=true'], {});
  let templateBody = readTemplate(synthDir);

  const existing = await readNativeRoot(cfn, stackName, true);
  if (!existing) {
    const fresh = JSON.parse(templateBody) as CfnTemplate;
    const { installation, createdOrganization } = input;
    if (createdOrganization && (!installation || createdOrganization.rootId !== input.rootId || !cfn.getTemplate)) {
      throw new Error('verified organization coordinates and native template readback are required for a portal baseline');
    }
    const stamped = installation && (createdOrganization ? initialManifestTemplate(fresh, installation, createdOrganization) :
      manifestTemplate(fresh, initialManifest(installation, fresh)));
    let createArn: string | undefined;
    await createReadyChangeSet(cfn, { stackName, changeSetType: 'CREATE', templateBody: stamped ? JSON.stringify(stamped) : templateBody,
      ...(installation ? { tags: { 'org-forge:installation': installation.installationId } } : {}),
      ...(createdOrganization && installation && stamped ? { pinCreate: (native, changeSetName) => {
        const arn = native?.StackId;
        const prefix = `arn:aws:cloudformation:${installation.homeRegion}:${installation.managementAccountId}:changeSet/${changeSetName}/`;
        if (!isNativeRootStackArn(arn, installation) || !native?.Id?.startsWith(prefix) ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(native.Id.slice(prefix.length))) {
          throw new Error('native bootstrap CREATE identities are unavailable or foreign');
        }
        createArn = arn;
        return { StackName: arn, ChangeSetName: native.Id, ClientRequestToken: genesisCreateToken(arn, parseInventoryManifest(stamped.Metadata?.OrgForgeInventory)) };
      } } : {}),
    });
    if (createdOrganization && !createArn) throw new Error('native portal baseline CREATE identity was not pinned');
    const nameOrArn = createArn ?? stackName;
    await cfn.waitFor('StackCreateComplete', { StackName: nameOrArn });
    const created = createArn ? await readNativeRoot(cfn, createArn) : await describeStackOrNull(cfn, stackName);
    if (!created) throw new Error(`stack ${stackName} vanished after create: recovery: inspect CloudFormation before retrying`);
    if (createArn) {
      if (created.StackStatus !== 'CREATE_COMPLETE' ||
          created.Tags?.filter(t => t.Key === 'org-forge:installation').length !== 1 ||
          !created.Tags.some(t => t.Key === 'org-forge:installation' && t.Value === installation?.installationId)) {
        throw new Error('native bootstrap CREATE ownership or state could not be verified');
      }
    }
    const ids = toIds(created);
    await protectRoot(cfn, createArn);
    if (createArn && stamped) {
      const readback = await cfn.getTemplate!({ StackName: createArn });
      if (!readback.TemplateBody || templateFingerprint(JSON.parse(readback.TemplateBody)) !== templateFingerprint(stamped)) {
        throw new Error('native bootstrap CREATE template did not verify; recovery: inspect the protected root before retrying');
      }
    }
    return ids;
  }

  const status = existing.StackStatus ?? '';
  if (existing.StackName !== stackName) throw new Error('native bootstrap root stack identity mismatch');
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(status)) {
    throw new Error(
      `management stack is in ${status}: recovery: inspect CloudFormation events, import or delete the failed stack manually — bootstrap refuses to recreate accounts blindly`,
    );
  }
  if (!cfn.getTemplate) throw new Error('native bootstrap update requires reading the deployed template');
  const original = await cfn.getTemplate({ StackName: stackName });
  if (!original.TemplateBody) throw new Error('native bootstrap template is unavailable');
  const deployed = JSON.parse(original.TemplateBody) as CfnTemplate;
  const manifest = parseInventoryManifest(deployed.Metadata?.OrgForgeInventory);
  if (input.config.organizationName !== manifest.installation.organizationName || input.config.homeRegion !== manifest.installation.homeRegion) {
    throw new Error('bootstrap installation identity mismatch');
  }
  if (input.installation) {
    if (Object.entries(input.installation).some(([key, value]) => manifest.installation[key as keyof InstallationIdentity] !== value)) {
      throw new Error('bootstrap installation identity mismatch');
    }
  }
  const fresh = preserveDeploymentTrust(JSON.parse(templateBody) as CfnTemplate, withNativeTrustBinding(deployed, toIds(existing).accountIds.orgInfra));
  fresh.Metadata = { ...deployed.Metadata, ...fresh.Metadata };
  templateBody = JSON.stringify(manifestTemplate(fresh, manifest));
  const latest = (await cfn.getTemplate({ StackName: stackName })).TemplateBody;
  if (!latest || templateFingerprint(JSON.parse(latest)) !== templateFingerprint(deployed)) {
    throw new Error('native bootstrap template changed concurrently: recovery: serialize writers, reread ownership and retry');
  }
  if (typeof existing.EnableTerminationProtection !== 'boolean') throw new Error('native root termination protection state is unavailable');
  if (await createReadyChangeSet(cfn, { stackName, changeSetType: 'UPDATE', templateBody }) === 'no-changes') {
    await protectRoot(cfn);
    return toIds(existing);
  }
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
  const updated = await describeStackOrNull(cfn, stackName);
  if (!updated) throw new Error(`stack ${stackName} vanished after update: recovery: inspect CloudFormation before retrying`);
  const ids = toIds(updated);
  await protectRoot(cfn);
  return ids;
}

export async function ensureDeploymentTrust(
  cfn: CfnClient,
  stackName: string,
  codeBuildRoleArn: string,
  opts: { currentTemplate?: CfnTemplate } = {},
): Promise<'narrowed' | 'unchanged'> {
  if (stackName !== 'OrgForgeBootstrapStack') throw new Error('trust handoff requires the native OrgForgeBootstrapStack root');
  if (!cfn.getTemplate) throw new Error('cannot narrow trust without reading the current native template');
  const stack = await describeStackOrNull(cfn, stackName);
  if (!stack || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.StackStatus ?? '')) {
    throw new Error('cannot narrow deployment trust without a terminal-good native stack: recovery: inspect CloudFormation');
  }
  const current = (await cfn.getTemplate({ StackName: stackName })).TemplateBody;
  if (!current) throw new Error('cannot narrow trust without the current native template');
  const deployed = JSON.parse(current) as CfnTemplate;
  if (opts.currentTemplate && templateFingerprint(opts.currentTemplate) !== templateFingerprint(deployed)) throw new Error('native template changed before trust handoff');
  const verified = withNativeTrustBinding(deployed, toIds(stack).accountIds.orgInfra);
  const trust = JSON.parse(buildDeploymentTrustTemplate(JSON.stringify(verified), codeBuildRoleArn)) as CfnTemplate;
  const narrowed = structuredClone(deployed);
  deploymentRole(narrowed).AssumeRolePolicyDocument = deploymentRole(trust).AssumeRolePolicyDocument;
  await protectRoot(cfn);
  if (templateFingerprint(narrowed) === templateFingerprint(deployed)) return 'unchanged';
  const latest = (await cfn.getTemplate({ StackName: stackName })).TemplateBody;
  if (!latest || templateFingerprint(JSON.parse(latest)) !== templateFingerprint(deployed)) throw new Error('native template changed concurrently before trust handoff');
  if (await createReadyChangeSet(cfn, { stackName, changeSetType: 'UPDATE', templateBody: JSON.stringify(narrowed) }) === 'no-changes') return 'unchanged';
  await cfn.waitFor('StackUpdateComplete', { StackName: stackName });
  return 'narrowed';
}
