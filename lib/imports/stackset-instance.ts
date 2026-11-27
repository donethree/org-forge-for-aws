import { isDeepStrictEqual } from 'node:util';
import type { CreateStackInstancesCommandInput, StackInstance, StackResourceSummary, StackSetOperation, StackSetOperationResultSummary } from '@aws-sdk/client-cloudformation';
import { IMPORT_STACK_SET, memberEntryRoleName } from './contracts.js';
import { importRoleIdSchema, type ImportAttempt, type ImportInstanceProof, type ImportInstanceTarget, type ImportReceipt } from './inventory.js';
export type { ImportAttempt, ImportInstanceProof, ImportInstanceTarget } from './inventory.js';

export interface ImportInstanceDeps {
  revalidate(): Promise<void>;
  persist(receipt: ImportReceipt): Promise<ImportReceipt>;
  operationId(): string;
  sleep(): Promise<void>;
  create(input: CreateStackInstancesCommandInput): Promise<string | undefined>;
  operation(attempt: ImportAttempt): Promise<StackSetOperation | undefined>;
  results(attempt: ImportAttempt): Promise<StackSetOperationResultSummary[]>;
  instance(target: ImportInstanceTarget): Promise<StackInstance | undefined>;
  verifyRole(proof: Omit<ImportInstanceProof, 'roleId'>): Promise<{ account?: string; callerArn?: string; callerId?: string;
    roleArn?: string; roleId?: string; ownedRoleId?: string; resources: StackResourceSummary[] }>;
}

const attemptInProgress = new Set(['QUEUED', 'RUNNING', 'STOPPING']);
const polls = 100;

async function completeAttempt(deps: ImportInstanceDeps, attempt: ImportAttempt, established = false) {
  const { target: t, operationId } = attempt;
  let operation = await deps.operation(attempt);
  if (!operation) {
    if (established) throw new Error('the operation for an owned StackSet instance is missing');
    if (await deps.instance(t)) throw new Error('an unverified StackSet instance already exists');
    await deps.revalidate();
    const id = await deps.create({ StackSetName: t.stackSetId, OperationId: operationId, CallAs: 'SELF', Regions: [t.region],
      DeploymentTargets: { OrganizationalUnitIds: [t.ouId], Accounts: [t.accountId], AccountFilterType: 'INTERSECTION' } });
    if (id !== operationId) throw new Error('StackSet create did not return the journaled operation ID');
  }
  for (let poll = 0; poll < polls; poll++) {
    operation ??= await deps.operation(attempt);
    if (operation && (operation.OperationId !== operationId || operation.StackSetId !== t.stackSetId || operation.Action !== 'CREATE')) {
      throw new Error('unexpected StackSet operation binding');
    }
    if (operation && !attemptInProgress.has(operation.Status ?? '')) {
      const results = await deps.results(attempt);
      const result = results[0];
      if (results.length !== 1 || result.Account !== t.accountId || result.Region !== t.region || result.OrganizationalUnitId !== t.ouId) {
        throw new Error('StackSet operation has no exact single target result');
      }
      if (operation.Status === 'STOPPED' && result.Status === 'CANCELLED' && !await deps.instance(t)) return 'cancelled';
      if (operation.Status === 'SUCCEEDED' && result.Status === 'SUCCEEDED') return 'succeeded';
      throw new Error('StackSet target did not succeed; review the recorded operation before repair');
    }
    await deps.sleep();
    operation = undefined;
  }
  throw new Error('StackSet operation still unresolved; rerun to resume the same operation');
}

export async function ensureImportInstance(deps: ImportInstanceDeps, initial: ImportReceipt, t: ImportInstanceTarget): Promise<ImportInstanceProof> {
  if (initial.phase === 'registered' || initial.ouId !== t.ouId || initial.accountId !== t.accountId || !t.stackSetId.startsWith(`${IMPORT_STACK_SET}:`) ||
      (initial.attempt && !isDeepStrictEqual(initial.attempt.target, t)) || (initial.instance && !isDeepStrictEqual(initial.instance.target, t))) {
    throw new Error('StackSet target differs from recorded import placement');
  }
  let r = initial;
  const newAttempt = async () => {
    await deps.revalidate();
    const attempt = { target: t, operationId: deps.operationId() };
    if (attempt.operationId === r.attempt?.operationId) throw new Error('replacement attempt needs a distinct operation ID');
    r = await deps.persist({ ...r, attempt });
    if (!isDeepStrictEqual(r.attempt, attempt)) throw new Error('StackSet attempt was not durably recorded');
    return attempt;
  };
  let attempt = r.attempt ?? await newAttempt();
  let outcome = await completeAttempt(deps, attempt, !!r.instance);
  if (outcome === 'cancelled' && !r.instance) {
    attempt = await newAttempt();
    outcome = await completeAttempt(deps, attempt);
  }
  if (outcome !== 'succeeded') throw new Error('StackSet instance attempt was cancelled; review and retry');
  const instance = await deps.instance(t);
  const stackId = instance?.StackId;
  if (!instance || instance.StackSetId !== t.stackSetId || instance.Account !== t.accountId || instance.Region !== t.region ||
      instance.OrganizationalUnitId !== t.ouId || instance.Status !== 'CURRENT' || instance.StackInstanceStatus?.DetailedStatus !== 'SUCCEEDED' ||
      instance.LastOperationId !== attempt.operationId || !stackId?.startsWith(`arn:aws:cloudformation:${t.region}:${t.accountId}:stack/StackSet-${IMPORT_STACK_SET}-`) ||
      (r.instance && r.instance.stackId !== stackId)) throw new Error('expected current StackSet instance is missing or changed');

  const role = memberEntryRoleName('imported');
  const expectedRole = { target: t, stackId, roleArn: `arn:aws:iam::${t.accountId}:role/${role}` };
  await deps.revalidate();
  const live = await deps.verifyRole(expectedRole);
  if (live.account !== t.accountId || !live.callerArn?.startsWith(`arn:aws:sts::${t.accountId}:assumed-role/${role}/`) || live.roleArn !== expectedRole.roleArn ||
      !live.roleId || !importRoleIdSchema.safeParse(live.roleId).success || live.roleId !== live.ownedRoleId ||
      live.callerId !== `${live.roleId}:${live.callerArn.split('/').at(-1)}` || (r.instance && r.instance.roleId !== live.roleId) ||
      live.resources.length !== 1 || !live.resources.some((resource) => resource.LogicalResourceId === 'ImportedAccountAccessRole' &&
        resource.PhysicalResourceId === role && resource.ResourceType === 'AWS::IAM::Role' && ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(resource.ResourceStatus ?? ''))) {
    throw new Error('reserved IAM role ownership could not be proven by its StackSet instance');
  }
  const proof = { ...expectedRole, roleId: live.roleId };
  if (!r.instance) await deps.persist({ ...r, phase: 'role-ready', instance: proof });
  return proof;
}
