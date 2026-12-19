import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  CreateChangeSetCommand, DescribeChangeSetCommand, ExecuteChangeSetCommand, GetTemplateCommand,
  type CloudFormationClient, type CreateChangeSetInput, type CreateChangeSetOutput, type DescribeChangeSetInput,
  type DescribeChangeSetOutput, type ExecuteChangeSetInput, type ResourceChange,
} from '@aws-sdk/client-cloudformation';
import { readCloudTrailStack } from '../inventory/cfn-adapter.js';
import { templateFingerprint } from '../inventory/manifest.js';
import type { CfnTemplate, OwnedStackSnapshot } from '../inventory/types.js';
import {
  cloudFormationChangeSetName, cloudFormationStackPartition, cloudTrailAccountId, cloudTrailOwnershipSchema,
  cloudTrailRegion, cloudTrailRevision, cloudTrailStackNames, type CloudTrailOwnershipState,
  type CloudTrailResourceReceipt, type CloudTrailStackKind,
} from './ownership.js';

export interface CloudTrailStackIntent {
  kind: CloudTrailStackKind;
  accountId: string;
  region: string;
  /** Defaults to the commercial AWS partition. */
  partition?: string;
  stackName: string;
  installationId: string;
  revision: string;
  template: CfnTemplate;
  logicalResourceId: string;
  expectedPhysicalId: string;
  /** Required for a trail: the TrailArn output, separate from the TrailName physical ID. */
  expectedOutput?: { key: string; value: string };
}

export interface CloudTrailAppliedStack {
  stackId: string;
  physicalId: string;
  /** True only when this call executed a native change set. */
  changed: boolean;
  /** Always the original activation start, even after subsequent UPDATEs. */
  lastApplyStartedAt: string;
}

type StackEvidence = Pick<OwnedStackSnapshot, 'template' | 'physicalIds' | 'outputs'>;
export type CloudTrailNativeStack = Pick<OwnedStackSnapshot, 'stackId' | 'stackName' | 'status' | 'tags'> &
  Partial<StackEvidence> & { roleArn?: string };

type ChangeSetKey = { StackName: string; ChangeSetName: string };
type Checkpoint = { state?: CloudTrailOwnershipState; rootFingerprint: string };
type ReadDeps = Pick<CloudTrailNativeDeps, 'sleep'> & {
  driver: Pick<CloudTrailNativeDriver, 'readStack' | 'describeChangeSet' | 'readChangeSetTemplate'>;
};
export interface CloudTrailNativeDriver {
  readStack(nameOrId: string): Promise<CloudTrailNativeStack | null>;
  createChangeSet(input: CreateChangeSetInput): Promise<Pick<CreateChangeSetOutput, 'Id' | 'StackId'>>;
  describeChangeSet(input: DescribeChangeSetInput): Promise<Omit<DescribeChangeSetOutput, '$metadata'>>;
  readChangeSetTemplate(input: ChangeSetKey): Promise<CfnTemplate>;
  executeChangeSet(input: ExecuteChangeSetInput): Promise<unknown>;
}

export interface CloudTrailNativeDeps {
  driver: CloudTrailNativeDriver;
  /** Read the current verified root and its native template fingerprint. */
  readOwnership(): Promise<Checkpoint>;
  /** Update only the CloudTrail field, rejecting any change from the expected verified root fingerprint. */
  persistOwnership(expectedRootFingerprint: string, state: CloudTrailOwnershipState): Promise<void>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/** Uses the supplied caller's CloudFormation client; never supplies a service role. */
export function createCloudTrailNativeDriver(client: Pick<CloudFormationClient, 'send'>): CloudTrailNativeDriver {
  return {
    readStack: nameOrId => readCloudTrailStack(client, nameOrId),
    createChangeSet: input => client.send(new CreateChangeSetCommand(input)),
    describeChangeSet: input => client.send(new DescribeChangeSetCommand(input)),
    async readChangeSetTemplate(input) {
      const result = await client.send(new GetTemplateCommand({ ...input, TemplateStage: 'Original' }));
      if (!result.TemplateBody) throw new Error('CloudTrail change set has no original template; operator recovery required');
      return JSON.parse(result.TemplateBody);
    },
    executeChangeSet: input => client.send(new ExecuteChangeSetCommand(input)),
  };
}

const tagKey = 'org-forge:installation';
const settled = new Set(['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE']);
const maxPolls = 180;
type Target = CloudTrailStackIntent & { partition: string };
type Stack = CloudTrailNativeStack & StackEvidence;
export interface CloudTrailNativePreflight {
  readonly physicalExists: boolean;
  readonly pending: boolean;
  readonly evidenceFingerprint: string;
}
type ApplyGuard = { expected: CloudTrailNativePreflight; beforeFirstMutation?: () => Promise<void>;
  /** An owned archive UPDATE only. Reconfirm the original S3 policy immediately before execute. */
  archivePolicyOnly?: () => Promise<void> };

/** The native driver supplies this message itself; raw SDK errors are not safe to report. */
export class CloudTrailNativeRecoveryError extends Error {}

function recovery(target: Target, reason: string): never {
  throw new CloudTrailNativeRecoveryError(`CloudTrail ${target.stackName} (${target.accountId}/${target.region}): ${reason}; operator recovery required`);
}

function verifyStack(target: Target, stackId: string, stack: CloudTrailNativeStack | null): CloudTrailNativeStack {
  if (!stack) recovery(target, `missing recorded stack ${stackId}`);
  if (stack.stackId !== stackId || stack.stackName !== target.stackName ||
      cloudFormationStackPartition(stackId, target) !== target.partition) recovery(target, 'native stack identity mismatch');
  if (stack.roleArn !== undefined) recovery(target, 'unexpected CloudFormation RoleARN');
  // CloudFormation does not necessarily apply the CREATE change-set tags until execution.
  const tag = stack.tags[tagKey];
  if (tag !== target.installationId && !(tag === undefined && stack.status === 'REVIEW_IN_PROGRESS')) {
    recovery(target, 'missing or foreign installation tag');
  }
  return stack;
}

function hasTrailArnBinding(template: CfnTemplate, logicalResourceId: string): boolean {
  const output = template.Outputs?.TrailArn;
  if (!output || typeof output !== 'object' || !('Value' in output)) return false;
  const value = output.Value;
  if (!value || typeof value !== 'object' || !('Fn::GetAtt' in value) || Object.keys(value).length !== 1) return false;
  const getAtt = value['Fn::GetAtt'];
  return Array.isArray(getAtt) && getAtt.length === 2 && getAtt[0] === logicalResourceId && getAtt[1] === 'Arn';
}

function verifyResource(target: Target, stack: CloudTrailNativeStack): asserts stack is Stack {
  const resourceType = target.kind === 'archive' ? 'AWS::S3::Bucket' : 'AWS::CloudTrail::Trail';
  const nameProperty = target.kind === 'archive' ? 'BucketName' : 'TrailName';
  const { template } = stack;
  const resource = template?.Resources?.[target.logicalResourceId];
  if (resource?.Type !== resourceType || resource.Properties?.[nameProperty] !== target.expectedPhysicalId ||
      stack.physicalIds?.[target.logicalResourceId] !== target.expectedPhysicalId || !template || !stack.outputs) {
    recovery(target, 'native physical resource proof does not match');
  }
  if (target.kind === 'trail' && !hasTrailArnBinding(template, target.logicalResourceId)) {
    recovery(target, 'native stack output TrailArn is not bound to the pinned trail Arn attribute');
  }
  if (target.expectedOutput && stack.outputs[target.expectedOutput.key] !== target.expectedOutput.value) {
    recovery(target, `native stack output ${target.expectedOutput.key} does not match`);
  }
}

function verifyReceipt(target: Target, receipt: CloudTrailResourceReceipt) {
  if (receipt.accountId !== target.accountId || receipt.region !== target.region ||
      cloudFormationStackPartition(receipt.stackId, target) !== target.partition ||
      !cloudFormationChangeSetName(receipt.createChangeSetId, target) ||
      (receipt.state === 'owned' && receipt.physicalId !== target.expectedPhysicalId)) recovery(target, 'CloudTrail checkpoint identity mismatch');
}

async function prepare(target: Target, driver: CloudTrailNativeDriver, type: 'CREATE' | 'UPDATE', stack?: Stack): Promise<ChangeSetKey> {
  const ChangeSetName = `org-forge-cloudtrail-${randomUUID()}`;
  const { Id, StackId } = await driver.createChangeSet({ StackName: stack?.stackId ?? target.stackName, ChangeSetName,
    ChangeSetType: type, TemplateBody: JSON.stringify(target.template), ClientToken: ChangeSetName,
    ...(type === 'CREATE' ? { Tags: [{ Key: tagKey, Value: target.installationId }] } : {}),
  });
  if (!StackId || !Id || cloudFormationStackPartition(StackId, target) !== target.partition ||
      cloudFormationChangeSetName(Id, target) !== ChangeSetName || (stack && stack.stackId !== StackId)) {
    recovery(target, 'invalid prepared change set or stack identity');
  }
  return { StackName: StackId, ChangeSetName: Id };
}

function verifyChangeSet(target: Target, key: ChangeSetKey, page: Omit<DescribeChangeSetOutput, '$metadata'>) {
  if (page.StackId !== key.StackName || page.StackName !== target.stackName || page.ChangeSetId !== key.ChangeSetName ||
      page.IncludeNestedStacks || page.ParentChangeSetId) recovery(target, 'native change set identity mismatch');
}

async function waitFor<T>(target: Target, deps: Pick<ReadDeps, 'sleep'>, what: string, check: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < maxPolls; i++) {
    const value = await check();
    if (value !== undefined) return value;
    if (i + 1 < maxPolls) await (deps.sleep ?? delay)(10_000);
  }
  return recovery(target, `timed out waiting for ${what}`);
}

async function readyChanges(target: Target, key: ChangeSetKey, deps: ReadDeps, create: boolean, fingerprint: string) {
  const changes: ResourceChange[] = [];
  const seen = new Set<string>();
  let NextToken: string | undefined;
  const readPage = async (token?: string) => {
    const page = await deps.driver.describeChangeSet({ ...key, ...(token ? { NextToken: token } : {}) });
    verifyChangeSet(target, key, page);
    return page;
  };
  let page = await waitFor(target, deps, 'change set readiness', async () => {
    const first = await readPage();
    return first.Status === 'CREATE_PENDING' || first.Status === 'CREATE_IN_PROGRESS' ? undefined : first;
  });
  for (;;) {
    if (page.Status !== 'CREATE_COMPLETE' || page.ExecutionStatus !== 'AVAILABLE' || !Array.isArray(page.Changes)) {
      recovery(target, `change set is not complete and available (${page.Status ?? 'unknown'}/${page.ExecutionStatus ?? 'unknown'})`);
    }
    const tags = page.Tags?.filter(t => t.Key === tagKey) ?? [];
    if ((create && tags.length !== 1) || (tags.length && (tags.length !== 1 || tags[0].Value !== target.installationId))) {
      recovery(target, 'change set installation tag mismatch');
    }
    for (const change of page.Changes) {
      if (change.Type !== 'Resource' || !change.ResourceChange) recovery(target, 'unrecognized change set entry');
      changes.push(change.ResourceChange);
    }
    NextToken = page.NextToken;
    if (!NextToken) break;
    if (seen.has(NextToken) || seen.size >= maxPolls) recovery(target, 'incomplete change set pagination');
    seen.add(NextToken);
    page = await readPage(NextToken);
  }
  if (templateFingerprint(await deps.driver.readChangeSetTemplate(key)) !== fingerprint) recovery(target, 'change set original template mismatch');
  return changes;
}

function guardChanges(target: Target, changes: ResourceChange[], before?: Stack) {
  const planned = target.template.Resources;
  const seen = new Set<string>();
  const old = Object.entries(before?.template.Resources ?? {});
  if (before && (old.length !== Object.keys(planned).length || old.some(([id, resource]) =>
    planned[id]?.Type !== resource.Type || !before.physicalIds[id]))) recovery(target, 'unsafe UPDATE resource layout');
  for (const ch of changes) {
    const id = ch.LogicalResourceId;
    if (!id || !Object.hasOwn(planned, id) || ch.ResourceType !== planned[id].Type || seen.has(id) || ch.ChangeSetId ||
        (before ? ch.Action !== 'Modify' || ch.Replacement !== 'False' || ch.PhysicalResourceId !== before.physicalIds[id] : ch.Action !== 'Add')) {
      recovery(target, 'unsafe change set: refusing unpinned resource changes, deletion or replacement');
    }
    seen.add(id);
  }
  if (!seen.size || (!before && seen.size !== Object.keys(planned).length)) recovery(target, 'change set has incomplete resource changes');
}

function stateFingerprint(state: CloudTrailOwnershipState | undefined) {
  return templateFingerprint({ Resources: {}, Metadata: { cloudTrail: state ?? {} } });
}

async function checkCheckpoint(target: Target, deps: CloudTrailNativeDeps, expected: Checkpoint) {
  const current = await deps.readOwnership();
  if (current.rootFingerprint !== expected.rootFingerprint || stateFingerprint(current.state) !== stateFingerprint(expected.state)) {
    recovery(target, 'root checkpoint or fingerprint drifted before native execute');
  }
}

async function waitForStack(target: Target, stackId: string, deps: ReadDeps, operation: 'CREATE' | 'UPDATE',
  previous?: { status: string; fingerprint: string }) {
  let sawUpdateProgress = false;
  return waitFor(target, deps, `stack ${stackId} ${operation}`, async () => {
    const stack = verifyStack(target, stackId, await deps.driver.readStack(stackId));
    // The baseline can be stale just after Execute, but a return to its rollback
    // state after observing UPDATE progress must not be ignored.
    if (previous && stack.status === previous.status && stack.template &&
        !(sawUpdateProgress && stack.status === 'UPDATE_ROLLBACK_COMPLETE') &&
        templateFingerprint(stack.template) === previous.fingerprint) return undefined;
    if (stack.status === `${operation}_COMPLETE`) return stack;
    if (operation === 'CREATE' && ['REVIEW_IN_PROGRESS', 'CREATE_IN_PROGRESS'].includes(stack.status)) return undefined;
    if (operation === 'UPDATE' && ['UPDATE_IN_PROGRESS', 'UPDATE_COMPLETE_CLEANUP_IN_PROGRESS'].includes(stack.status)) {
      sawUpdateProgress = true;
      return undefined;
    }
    return recovery(target, `stack ${stackId} is ${stack.status}`);
  });
}

async function verifyCompletedCreate(target: Target, stack: CloudTrailNativeStack, receipt: Extract<CloudTrailResourceReceipt, { state: 'pending' }>,
  deps: ReadDeps): Promise<void> {
  verifyResource(target, stack);
  if (stack.status !== 'CREATE_COMPLETE' || templateFingerprint(stack.template) !== receipt.templateFingerprint) {
    recovery(target, 'applied CREATE template does not match the checkpoint');
  }
  const key = { StackName: receipt.stackId, ChangeSetName: receipt.createChangeSetId };
  const page = await deps.driver.describeChangeSet(key);
  verifyChangeSet(target, key, page);
  if (page.Status !== 'CREATE_COMPLETE' || page.ExecutionStatus !== 'EXECUTE_COMPLETE') recovery(target, 'recorded change set did not complete execution');
}

async function finishCreate(target: Target, stack: CloudTrailNativeStack, receipt: Extract<CloudTrailResourceReceipt, { state: 'pending' }>,
  deps: CloudTrailNativeDeps, checkpoint: Checkpoint, changed: boolean, beforePromote?: () => Promise<void>): Promise<CloudTrailAppliedStack> {
  await verifyCompletedCreate(target, stack, receipt, deps);
  const owned = { ...receipt, state: 'owned' as const, physicalId: target.expectedPhysicalId };
  if (beforePromote) await beforePromote();
  await deps.persistOwnership(checkpoint.rootFingerprint, { ...checkpoint.state, [target.kind]: owned });
  return applied(owned, changed);
}

function applied(owned: Extract<CloudTrailResourceReceipt, { state: 'owned' }>, changed: boolean): CloudTrailAppliedStack {
  const { stackId, physicalId, lastApplyStartedAt } = owned;
  return { stackId, physicalId, changed, lastApplyStartedAt };
}

function checkedIntent(input: CloudTrailStackIntent): Target {
  // Work from one snapshot of the approved intent throughout asynchronous operations.
  const target = { ...structuredClone(input), partition: input.partition ?? 'aws' };
  const managementAccount = /^org-forge:(\d{12}):o-[a-z0-9]+$/.exec(target.installationId)?.[1];
  if (target.stackName !== cloudTrailStackNames[target.kind] || !managementAccount ||
      (target.kind === 'trail') !== (target.accountId === managementAccount) ||
      !cloudTrailAccountId.safeParse(target.accountId).success || !cloudTrailRegion.safeParse(target.region).success ||
      !cloudTrailRevision.safeParse(target.revision).success || !/^aws(?:-[a-z0-9]+)*$/.test(target.partition)) {
    recovery(target, 'invalid CloudTrail intent coordinates or approval revision');
  }
  // Validate the intended primary identifier and separate ARN proof before any CloudFormation writes.
  const resource = target.template.Resources?.[target.logicalResourceId];
  const expectedType = target.kind === 'archive' ? 'AWS::S3::Bucket' : 'AWS::CloudTrail::Trail';
  if (!target.expectedPhysicalId || resource?.Type !== expectedType ||
      resource.Properties?.[target.kind === 'archive' ? 'BucketName' : 'TrailName'] !== target.expectedPhysicalId ||
      (target.kind === 'archive' && target.expectedOutput && !Object.hasOwn(target.template.Outputs ?? {}, target.expectedOutput.key)) ||
      Buffer.byteLength(JSON.stringify(target.template), 'utf8') > 51_200) recovery(target, 'invalid CloudTrail intent template or resource binding');
  if (target.kind === 'trail') {
    const trailArn = `arn:${target.partition}:cloudtrail:${target.region}:${target.accountId}:trail/${target.expectedPhysicalId}`;
    if (target.expectedOutput?.key !== 'TrailArn' || target.expectedOutput.value !== trailArn ||
        !hasTrailArnBinding(target.template, target.logicalResourceId)) {
      recovery(target, 'intent needs the exact TrailArn output bound to the pinned trail Arn attribute');
    }
  }

  return target;
}

async function readNativeTarget(target: Target, deps: ReadDeps, checkpoint: Checkpoint) {
  if (checkpoint.state) cloudTrailOwnershipSchema.parse(checkpoint.state);
  const receipt = structuredClone(checkpoint.state?.[target.kind]);
  if (receipt) verifyReceipt(target, receipt);
  const found = await deps.driver.readStack(receipt?.stackId ?? target.stackName);
  if (receipt) return { receipt, stack: verifyStack(target, receipt.stackId, found) };
  if (found) recovery(target, 'unrecorded native stack or CREATE review; refusing adoption');
  return { receipt: undefined, stack: null };
}

function verifyPendingIntent(target: Target, receipt: Extract<CloudTrailResourceReceipt, { state: 'pending' }>, fingerprint: string) {
  if (receipt.revision !== target.revision) recovery(target, 'pending CREATE belongs to a different approved revision');
  if (receipt.templateFingerprint !== fingerprint) recovery(target, 'pending CREATE template does not match the approved template');
}

function nativeEvidence(receipt: CloudTrailResourceReceipt | undefined, stack: CloudTrailNativeStack | null) {
  return templateFingerprint({ Resources: {}, Metadata: { receipt, stack } });
}

function assertPreflightEvidence(target: Target, expected: CloudTrailNativePreflight,
  receipt: CloudTrailResourceReceipt | undefined, stack: CloudTrailNativeStack | null) {
  if (nativeEvidence(receipt, stack) !== expected.evidenceFingerprint) recovery(target, 'receipt or native stack changed since preflight');
}

/** Read-only guard shared with application. Native CREATE readiness waits never poll CloudTrail delivery. */
export async function preflightCloudTrailStack(input: CloudTrailStackIntent, deps: ReadDeps,
  checkpoint: Checkpoint): Promise<CloudTrailNativePreflight> {
  const target = checkedIntent(input);
  const { receipt, stack } = await readNativeTarget(target, deps, checkpoint);
  const pin = (physicalExists: boolean, observedStack = stack) => ({ physicalExists, pending: receipt?.state === 'pending',
    evidenceFingerprint: nativeEvidence(receipt, observedStack) });
  if (!receipt || !stack) return pin(false);
  if (receipt.state === 'owned') {
    if (!settled.has(stack.status)) recovery(target, `owned stack is ${stack.status}`);
    verifyResource(target, stack);
    return pin(true);
  }
  if (stack.status === 'CREATE_COMPLETE') {
    await verifyCompletedCreate(target, stack, receipt, deps);
    return pin(true);
  }
  const fingerprint = templateFingerprint(target.template);
  verifyPendingIntent(target, receipt, fingerprint);
  if (stack.status === 'CREATE_IN_PROGRESS') {
    const completed = await waitForStack(target, receipt.stackId, deps, 'CREATE');
    await verifyCompletedCreate(target, completed, receipt, deps);
    return pin(true, completed);
  }
  if (stack.status !== 'REVIEW_IN_PROGRESS') recovery(target, `pending CREATE stack is ${stack.status}`);
  const key = { StackName: receipt.stackId, ChangeSetName: receipt.createChangeSetId };
  guardChanges(target, await readyChanges(target, key, deps, true, fingerprint));
  return pin(false);
}

/** Recheck the pinned target without waiting for a new native phase. */
export async function assertCloudTrailStackPreflight(input: CloudTrailStackIntent, deps: ReadDeps, checkpoint: Checkpoint,
  expected: CloudTrailNativePreflight): Promise<CloudTrailNativeStack | null> {
  const target = checkedIntent(input);
  const { receipt, stack } = await readNativeTarget(target, deps, checkpoint);
  assertPreflightEvidence(target, expected, receipt, stack);
  if (receipt?.state === 'pending' && stack?.status === 'REVIEW_IN_PROGRESS') {
    const key = { StackName: receipt.stackId, ChangeSetName: receipt.createChangeSetId };
    const page = await deps.driver.describeChangeSet(key);
    verifyChangeSet(target, key, page);
    if (page.Status !== 'CREATE_COMPLETE' || page.ExecutionStatus !== 'AVAILABLE') recovery(target, 'CREATE change set changed since preflight');
  }
  return stack;
}

export async function applyOwnedCloudTrailStack(input: CloudTrailStackIntent, deps: CloudTrailNativeDeps,
  guard?: ApplyGuard): Promise<CloudTrailAppliedStack> {
  const target = checkedIntent(input);
  const fingerprint = templateFingerprint(target.template);
  let checkpoint = await deps.readOwnership();
  let { receipt, stack } = await readNativeTarget(target, deps, checkpoint);
  const { expected, beforeFirstMutation, archivePolicyOnly } = guard ?? {};
  if (expected) assertPreflightEvidence(target, expected, receipt, stack);
  if (archivePolicyOnly && (target.kind !== 'archive' || receipt?.state !== 'owned')) {
    recovery(target, 'policy-only update requires an already owned archive');
  }
  const existingReceipt = receipt !== undefined;
  if (!receipt) {
    if (beforeFirstMutation) await beforeFirstMutation();
    const key = await prepare(target, deps.driver, 'CREATE');
    receipt = { state: 'pending', accountId: target.accountId, region: target.region, stackId: key.StackName,
      createChangeSetId: key.ChangeSetName, revision: target.revision, templateFingerprint: fingerprint,
      lastApplyStartedAt: (deps.now ?? (() => new Date()))().toISOString() };
    const state = { ...checkpoint.state, [target.kind]: receipt };
    await deps.persistOwnership(checkpoint.rootFingerprint, state);
    checkpoint = await deps.readOwnership();
    if (stateFingerprint(checkpoint.state) !== stateFingerprint(state)) recovery(target, 'pending CREATE checkpoint was not persisted exactly');
    stack = verifyStack(target, receipt.stackId, await deps.driver.readStack(receipt.stackId));
    if (expected && stack.status !== 'REVIEW_IN_PROGRESS') recovery(target, 'new CREATE review changed since preflight');
  }
  if (!stack) return recovery(target, 'missing native stack evidence');

  if (receipt.state === 'pending') {
    if (stack.status === 'CREATE_COMPLETE') {
      const result = await finishCreate(target, stack, receipt, deps, checkpoint, false, beforeFirstMutation);
      if (receipt.templateFingerprint !== fingerprint) {
        throw new Error(`CloudTrail ${target.stackName}: recovered CREATE ownership but the current template is not applied; retry the approved run`);
      }
      return result;
    }
    verifyPendingIntent(target, receipt, fingerprint);
    const stackId = receipt.stackId;
    if (stack.status === 'CREATE_IN_PROGRESS') {
      return finishCreate(target, await waitForStack(target, stackId, deps, 'CREATE'), receipt, deps, checkpoint, false);
    }
    if (stack.status !== 'REVIEW_IN_PROGRESS') recovery(target, `pending CREATE stack is ${stack.status}`);
    const key = { StackName: stackId, ChangeSetName: receipt.createChangeSetId };
    guardChanges(target, await readyChanges(target, key, deps, true, fingerprint));
    const review = verifyStack(target, stackId, await deps.driver.readStack(stackId));
    if (review.status !== 'REVIEW_IN_PROGRESS') recovery(target, `CREATE review changed to ${review.status}`);
    if (expected && existingReceipt) assertPreflightEvidence(target, expected, receipt, review);
    if (existingReceipt && beforeFirstMutation) await beforeFirstMutation();
    await checkCheckpoint(target, deps, checkpoint);
    await deps.driver.executeChangeSet({ ...key, ClientRequestToken: cloudFormationChangeSetName(key.ChangeSetName, target), DisableRollback: true });
    return finishCreate(target, await waitForStack(target, stackId, deps, 'CREATE'), receipt, deps, checkpoint, true);
  }

  if (!settled.has(stack.status)) recovery(target, `owned stack is ${stack.status}`);
  verifyResource(target, stack);
  const before = templateFingerprint(stack.template);
  if (before === fingerprint) return applied(receipt, false);
  if (archivePolicyOnly) {
    const projected = structuredClone(stack.template);
    const current = projected.Resources.AuditBucketPolicy;
    const planned = target.template.Resources.AuditBucketPolicy;
    if (current?.Type !== 'AWS::S3::BucketPolicy' || !current.Properties || !planned?.Properties?.PolicyDocument ||
        stack.physicalIds.AuditBucketPolicy !== target.expectedPhysicalId) recovery(target, 'missing owned archive policy evidence');
    current.Properties.PolicyDocument = planned.Properties.PolicyDocument;
    if (templateFingerprint(projected) !== fingerprint) recovery(target, 'policy-only update changes other template fields');
  }
  if (beforeFirstMutation) await beforeFirstMutation();
  const key = await prepare(target, deps.driver, 'UPDATE', stack);
  const changes = await readyChanges(target, key, deps, false, fingerprint);
  guardChanges(target, changes, stack);
  if (archivePolicyOnly && (changes.length !== 1 || changes[0].LogicalResourceId !== 'AuditBucketPolicy')) {
    recovery(target, 'policy-only update would change other resources');
  }
  const fresh = verifyStack(target, stack.stackId, await deps.driver.readStack(stack.stackId));
  verifyResource(target, fresh);
  if (!settled.has(fresh.status) || fresh.status !== stack.status || templateFingerprint(fresh.template) !== before ||
      Object.entries(stack.physicalIds).some(([id, physicalId]) => fresh.physicalIds[id] !== physicalId)) {
    recovery(target, 'owned stack changed before UPDATE');
  }
  await checkCheckpoint(target, deps, checkpoint);
  if (archivePolicyOnly) await archivePolicyOnly();
  await deps.driver.executeChangeSet({ ...key, ClientRequestToken: cloudFormationChangeSetName(key.ChangeSetName, target) });
  const updated = await waitForStack(target, stack.stackId, deps, 'UPDATE', { status: stack.status, fingerprint: before });
  verifyResource(target, updated);
  if (templateFingerprint(updated.template) !== fingerprint ||
      Object.entries(stack.physicalIds).some(([id, physicalId]) => updated.physicalIds[id] !== physicalId)) {
    recovery(target, 'updated stack template or preserved physical IDs do not match');
  }
  return applied(receipt, true);
}
