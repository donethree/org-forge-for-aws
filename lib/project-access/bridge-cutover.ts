import { isDeepStrictEqual } from 'node:util';
import type { ResourceChange } from '@aws-sdk/client-cloudformation';
import { z } from 'zod';
import { manifestTemplate, templateFingerprint } from '../inventory/manifest.js';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type CfnTemplate, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { validateDeploymentOwnership } from '../pipeline/deployment-ownership.js';
import type { DeploymentTarget } from '../pipeline/deployment-target.js';
import { reconcileTargets } from '../pipeline/reconcile-targets.js';
import { deliveryNames } from '../project-delivery/names.js';

const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const roleId = z.string().regex(/^AROA[A-Z0-9]{17}$/);
const binding = { stackId: z.string().min(1), before: fingerprint, after: fingerprint };
const approvalSchema = z.strictObject({
  revision: z.string().regex(/^[a-f0-9]{40}$/), installationId: z.string().min(1), projectKey: z.string().min(1), accountId: z.string().regex(/^\d{12}$/),
  mode: z.literal('source-only-recovery').optional(),
  source: z.strictObject({ ...binding, authorRoleId: roleId, deploymentRoleId: roleId }),
  member: z.strictObject({ ...binding, roleId }),
});
export type BridgeCutoverApproval = z.infer<typeof approvalSchema>;

export interface BridgeCutoverDeps {
  loadInventory(): Promise<InventorySnapshot>;
  /** Compare-and-write the management root while the caller holds the cutover writer fence. */
  persistInventory(next: InventoryManifest, expectedRootFingerprint: string): Promise<void>;
  readStack(target: DeploymentTarget): Promise<OwnedStackSnapshot | null>;
  /** Direct IAM read of the exact role. Return the decoded policy document, not the stack definition. */
  readRole(arn: string): Promise<{ arn: string; roleId: string; trust: unknown } | null>;
  /** Use protected evidence about the actual consumers and authority; a Git grant cannot replace deployment access. */
  verifyContinuity(input: BridgeCutoverApproval & { bridgeArn: string; authorArn: string; deploymentArn: string }):
    Promise<'not-needed' | 'replacement-verified' | 'unverified'>;
  /** Recheck the pinned before-state and run guard on all pages before executing the pinned change-set ARN. Never create. */
  updateStack(update: { target: DeploymentTarget; template: CfnTemplate; expectedStackId: string; expectedBefore: string;
    guard(changes: readonly ResourceChange[]): void }): Promise<void>;
}

const arn = (account: string, name: string) => `arn:aws:iam::${account}:role/${name}`;
const strings = z.union([z.string().transform((s) => [s]), z.array(z.string()).min(1)]);
const principal = z.strictObject({ AWS: strings });
const principalArn = z.strictObject({ 'aws:PrincipalArn': strings });
const statement = z.strictObject({
  Effect: z.literal('Allow'), Action: strings, Principal: principal,
  Condition: z.union([z.strictObject({ ArnEquals: principalArn }), z.strictObject({ ArnLike: principalArn })]),
});
const document = z.strictObject({ Version: z.literal('2012-10-17'), Statement: z.array(z.unknown()).min(1) });
const denyStatement = z.strictObject({ Effect: z.literal('Deny'), Action: strings, Principal: z.union([z.literal('*'), principal]) });

/** Recognize only the shipped trust forms. Do not try to prove arbitrary IAM policies equivalent. */
function readTrust(value: unknown, account: string, bridgeRoleName?: string) {
  const policy = document.safeParse(value);
  if (!policy.success) throw new Error('unsupported legacy trust document');
  const identities = policy.data.Statement.map((raw) => {
    const deny = denyStatement.safeParse(raw);
    if (!bridgeRoleName && deny.success && isDeepStrictEqual(deny.data.Action, ['sts:AssumeRole']) &&
        (deny.data.Principal === '*' || isDeepStrictEqual(deny.data.Principal.AWS, ['*']))) return 'deny-all';
    const parsed = statement.safeParse(raw);
    if (!parsed.success) throw new Error('unsupported legacy trust statement');
    const { Action, Principal, Condition } = parsed.data;
    const root = /^arn:aws:iam::(\d{12}):root$/.exec(Principal.AWS[0]);
    if (!root || Principal.AWS.length !== 1 || !isDeepStrictEqual(Action, ['sts:AssumeRole'])) throw new Error('unsupported legacy trust principal or action');
    const [, owner] = root;
    if ('ArnEquals' in Condition) {
      const [identity, ...rest] = Condition.ArnEquals['aws:PrincipalArn'];
      const expected = owner === account ? arn(account, 'OrganizationAccountAccessRole') : bridgeRoleName && arn(owner, bridgeRoleName);
      if (identity === expected && rest.length === 0) return identity;
    } else if (owner === account) {
      const base = `arn:aws:iam::${account}:role/aws-reserved/sso.amazonaws.com/`;
      const values = Condition.ArnLike['aws:PrincipalArn'];
      if (values.length === 2 && values.includes(`${base}AWSReservedSSO_OrganizationAdmin_*`) && values.includes(`${base}*/AWSReservedSSO_OrganizationAdmin_*`)) return 'platform-sso';
    }
    throw new Error('unsupported legacy trust condition');
  });
  if (identities.includes('deny-all') && identities.length !== 1) throw new Error('unsupported mixed bridge trust');
  return { policy: policy.data, identities };
}

function approvedState(actual: CfnTemplate, expected: { before: string; after: string }, label: string): 'before' | 'after' {
  const digest = templateFingerprint(actual);
  if (digest === expected.before) return 'before';
  if (digest === expected.after) return 'after';
  throw new Error(`${label} template does not match the approved cutover`);
}

function ownedRole(stack: OwnedStackSnapshot, name: string) {
  const roles = Object.entries(stack.template.Resources).filter(([, r]) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === name);
  const [logicalId, role] = roles[0] ?? [];
  if (roles.length !== 1 || !logicalId || !role?.Properties || role.DeletionPolicy !== 'Retain' ||
      stack.physicalIds[logicalId] !== name || role.Condition !== undefined ||
      (role.Properties.Path !== undefined && role.Properties.Path !== '/')) throw new Error(`unexpected native role binding: ${name}`);
  return { logicalId, trust: role.Properties.AssumeRolePolicyDocument };
}

/** A historical member deactivation is not proof that either source role stopped trusting it. */
export async function verifyRetirementBridgeSourceTrust(inventory: InventorySnapshot, bridge: DeploymentTarget,
  { readStack, readRole }: Pick<BridgeCutoverDeps, 'readStack'> & Partial<Pick<BridgeCutoverDeps, 'readRole'>>): Promise<void> {
  const { manifest } = inventory;
  const { homeRegion, installationId } = manifest.installation;
  const project = Object.values(inventory.accounts).find((account) => account.accountId === bridge.accountId);
  const sourceAccount = inventory.accounts['foundation/source']?.accountId;
  const projectKey = project?.projectKey;
  if (!readRole || !sourceAccount || inventory.accountStates?.[sourceAccount] !== 'ACTIVE' || !projectKey ||
      projectKey !== bridge.projectKey || bridge.region !== homeRegion) throw new Error('native source bridge trust verification is required before retirement');
  const names = deliveryNames(installationId, projectKey);
  const source = manifest.targets?.find((t) => t.key === `member/${sourceAccount}/${homeRegion}/${names.foundationStackName}`);
  const state = source && manifest.targetStates?.[source.key];
  if (bridge.stackName !== `${names.stackPrefix}AuthorBridge` || source?.purpose !== 'project-foundation' || source.projectKey !== projectKey ||
      source.updateOwner !== 'foundation' || !['deploy', 'preserve'].includes(source.action) ||
      state?.state !== 'owned' || state.template || state.previousFingerprint) throw new Error('unsettled or unowned source bridge trust target');
  const stack = await readStack(source);
  if (!stack || stack.stackName !== source.stackName ||
      !stack.stackId.startsWith(`arn:aws:cloudformation:${homeRegion}:${sourceAccount}:stack/${source.stackName}/`) ||
      stack.tags['org-forge:installation'] !== installationId || stack.tags['org-forge:project'] !== projectKey ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status) || stack.template.Transform !== undefined) {
    throw new Error('unverified source stack for bridge retirement');
  }
  const bridgeArn = arn(bridge.accountId, names.authorBridgeRoleName);
  for (const name of [names.authorRoleName, names.sourceDeploymentRoleName]) {
    const roleArn = arn(sourceAccount, name);
    const templateTrust = readTrust(ownedRole(stack, name).trust, sourceAccount, names.authorBridgeRoleName).identities;
    if (templateTrust.includes(bridgeArn)) throw new Error('source stack still trusts the retiring bridge');
    const live = await readRole(roleArn);
    if (live?.arn !== roleArn || !roleId.safeParse(live.roleId).success ||
        !isDeepStrictEqual(templateTrust.sort(), readTrust(live.trust, sourceAccount, names.authorBridgeRoleName).identities.sort())) {
      throw new Error('live source IAM trust does not confirm bridge removal');
    }
  }
}

function bridgeChangeGuard(before: OwnedStackSnapshot, after: CfnTemplate, wave: 'source' | 'member') {
  function fail(): never { throw new Error(`${wave} bridge cutover change set does not match the approved in-place IAM changes`); }
  const expected = new Map<string, { type: string; physicalId: string; properties: string[] }>();
  const { Resources: oldResources, ...oldHeader } = before.template;
  const { Resources: newResources, ...newHeader } = after;
  if (!isDeepStrictEqual(oldHeader, newHeader) || Object.keys(oldResources).length !== Object.keys(newResources).length) fail();
  for (const [id, oldResource] of Object.entries(oldResources)) {
    const newResource = newResources[id];
    if (!newResource) fail();
    if (isDeepStrictEqual(oldResource, newResource)) continue;
    const { Properties: old = {}, ...oldDefinition } = oldResource;
    const { Properties: next = {}, ...newDefinition } = newResource;
    const allowed = oldResource.Type === 'AWS::IAM::Role' ? ['AssumeRolePolicyDocument', ...(wave === 'member' ? ['Policies'] : [])]
      : oldResource.Type === 'AWS::IAM::Policy' && wave === 'member' ? ['PolicyDocument'] : [];
    const properties = [...new Set([...Object.keys(old), ...Object.keys(next)])].filter((key) => !isDeepStrictEqual(old[key], next[key]));
    const physicalId = before.physicalIds[id];
    if (!isDeepStrictEqual(oldDefinition, newDefinition) || !physicalId || !properties.length || properties.some((prop) => !allowed.includes(prop))) fail();
    expected.set(id, { type: oldResource.Type, physicalId, properties });
  }

  // The submitted template, not CloudFormation's potentially truncated property values, pins the exact new documents.
  return (changes: readonly ResourceChange[]) => {
    const remaining = new Map(expected);
    for (const change of changes) {
      const id = change.LogicalResourceId ?? '';
      const binding = remaining.get(id);
      if (!binding || change.PhysicalResourceId !== binding.physicalId || change.ResourceType !== binding.type ||
          change.Action !== 'Modify' || change.Replacement !== 'False' || change.PolicyAction !== undefined ||
          !isDeepStrictEqual(change.Scope, ['Properties']) || !change.Details?.length) fail();
      const seen = new Set<string>();
      for (const detail of change.Details) {
        const target = detail.Target;
        const name = target?.Name;
        const path = `/Properties/${name}`;
        if (!name || !binding.properties.includes(name) || target?.Attribute !== 'Properties' || target.RequiresRecreation !== 'Never' ||
            (target.Path !== undefined && target.Path !== path && !target.Path.startsWith(`${path}/`)) ||
            detail.ChangeSource !== 'DirectModification' || detail.Evaluation !== 'Static') fail();
        seen.add(name);
      }
      if (seen.size !== binding.properties.length) fail();
      remaining.delete(id);
    }
    if (!expected.size || remaining.size) fail();
  };
}

/** A live caller must obtain approval independently of project inputs,
 * serialize the entire cutover with other stack and IAM writers, and bind each adapter to native ownership.
 * A verified checkpoint records deactivation, not proof of account isolation. */
export async function runApprovedBridgeCutover(input: { inventory: InventorySnapshot; revision: string; approval: BridgeCutoverApproval }, deps: BridgeCutoverDeps) {
  const approval = approvalSchema.parse(input.approval);
  const { installationId, projectKey, accountId } = approval;
  if (input.revision !== approval.revision) throw new Error('bridge cutover approval is for a different revision');
  if (approval.source.before === approval.source.after || approval.member.before === approval.member.after) throw new Error('bridge cutover requires distinct before and after templates');
  const { inventory } = input;
  const manifest = parseInventoryManifest(inventory.manifest);
  if (installationId !== manifest.installation.installationId) throw new Error('bridge cutover installation mismatch');
  const root = inventory.stacks[ROOT_INVENTORY_STACK];
  const checkRootIdentity = (current: OwnedStackSnapshot | undefined) => {
    if (!current || !root || current.stackId !== root.stackId || current.stackName !== ROOT_INVENTORY_STACK ||
        current.tags['org-forge:installation'] !== installationId ||
        !current.stackId.startsWith(`arn:aws:cloudformation:${manifest.installation.homeRegion}:${manifest.installation.managementAccountId}:stack/${ROOT_INVENTORY_STACK}/`) ||
        !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(current.status)) throw new Error('missing or unhealthy bridge cutover inventory root');
    return current;
  };
  const expectedRoot = templateFingerprint(checkRootIdentity(root).template);
  const checkInventory = async () => {
    const live = await deps.loadInventory();
    if (templateFingerprint(checkRootIdentity(live.stacks[ROOT_INVENTORY_STACK]).template) !== expectedRoot ||
        !isDeepStrictEqual(parseInventoryManifest(live.manifest), manifest)) throw new Error('bridge cutover inventory changed; inspect native state and retry');
  };
  await checkInventory();
  const sourceAccount = manifest.accounts['foundation/source']?.accountId;
  const member = Object.values(manifest.accounts).find((a) => a.accountId === accountId);
  if (!sourceAccount || inventory.accounts['foundation/source']?.accountId !== sourceAccount ||
      !member || member.kind !== 'project' || member.projectKey !== projectKey || inventory.accounts[member.key]?.accountId !== accountId ||
      inventory.accountStates?.[sourceAccount] !== 'ACTIVE' || inventory.accountStates?.[accountId] !== 'ACTIVE' || manifest.retirements?.[accountId]) {
    throw new Error('cutover needs the active native source and project accounts');
  }
  const { homeRegion } = manifest.installation;
  const names = deliveryNames(installationId, projectKey);
  const ownedTarget = (account: string, stackName: string, purpose: 'project-foundation' | 'author-bridge') => {
    const key = `member/${account}/${homeRegion}/${stackName}`;
    const target = manifest.targets?.find((t) => t.key === key);
    const state = manifest.targetStates?.[key];
    if (!target || target.purpose !== purpose || target.projectKey !== projectKey || target.updateOwner !== 'foundation' ||
        !(target.action === 'deploy' || target.action === 'preserve' || (purpose === 'author-bridge' && target.action === 'deactivate')) ||
        state?.state !== 'owned' || state.template || state.previousFingerprint) throw new Error(`unsettled or unowned cutover target: ${key}`);
    return target;
  };
  const source = ownedTarget(sourceAccount, names.foundationStackName, 'project-foundation');
  const bridge = ownedTarget(accountId, `${names.stackPrefix}AuthorBridge`, 'author-bridge');
  const authorArn = arn(sourceAccount, names.authorRoleName);
  const deploymentArn = arn(sourceAccount, names.sourceDeploymentRoleName);
  const bridgeArn = arn(accountId, names.authorBridgeRoleName);

  const readStack = async (target: DeploymentTarget, expectedStackId: string) => {
    const stack = await deps.readStack(target);
    if (!stack) throw new Error(`missing cutover stack: ${target.key}`);
    validateDeploymentOwnership({ StackName: stack.stackName, StackId: stack.stackId,
      Tags: Object.entries(stack.tags).map(([Key, Value]) => ({ Key, Value })) }, target.stackName,
    { installationId, accountId: target.accountId, region: target.region, expectedStackId });
    if (stack.tags['org-forge:project'] !== projectKey || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status) ||
        stack.template.Transform !== undefined) throw new Error(`unexpected cutover stack state: ${target.key}`);
    return stack;
  };
  const sourceRoles = [
    { name: names.authorRoleName, arn: authorArn, id: approval.source.authorRoleId },
    { name: names.sourceDeploymentRoleName, arn: deploymentArn, id: approval.source.deploymentRoleId },
  ];
  const checkLiveTrust = async (role: { arn: string; id: string }, expected: unknown, owner: string, sourceBridgeName?: string) => {
    const live = await deps.readRole(role.arn);
    if (live?.arn !== role.arn || live.roleId !== role.id) throw new Error(`cutover role identity mismatch: ${role.arn}`);
    if (!isDeepStrictEqual(readTrust(live.trust, owner, sourceBridgeName).identities.sort(), readTrust(expected, owner, sourceBridgeName).identities.sort())) {
      throw new Error(`cutover live trust disagrees with the approved template: ${role.arn}`);
    }
  };
  const checkSourceTrust = async (stack: OwnedStackSnapshot) => {
    for (const role of sourceRoles) await checkLiveTrust(role, ownedRole(stack, role.name).trust, sourceAccount, names.authorBridgeRoleName);
  };
  const checkMemberTrust = (stack: OwnedStackSnapshot) => checkLiveTrust({ arn: bridgeArn, id: approval.member.roleId },
    ownedRole(stack, names.authorBridgeRoleName).trust, accountId);

  const sourceStack = await readStack(source, approval.source.stackId);
  const memberStack = await readStack(bridge, approval.member.stackId);
  const sourceState = approvedState(sourceStack.template, approval.source, 'source');
  const memberState = approvedState(memberStack.template, approval.member, 'member');
  const recovery = approval.mode === 'source-only-recovery';
  if (recovery && (memberState !== 'after' || bridge.action !== 'deactivate')) {
    throw new Error('source-only recovery requires the already deactivated member bridge');
  }
  if ((!recovery && memberState === 'after' && sourceState === 'before') || (bridge.action === 'deactivate' && memberState !== 'after')) {
    throw new Error('bridge cutover native states disagree with source-first order');
  }

  const sourceAfter = structuredClone(sourceStack.template);
  for (const role of sourceRoles) {
    const owned = ownedRole(sourceStack, role.name);
    const { policy, identities } = readTrust(owned.trust, sourceAccount, names.authorBridgeRoleName);
    const kept = policy.Statement.filter((_, index) => identities[index] !== bridgeArn);
    if (!kept.length || (sourceState === 'after' && kept.length !== policy.Statement.length)) throw new Error('source trust does not support exact bridge removal');
    sourceAfter.Resources[owned.logicalId].Properties!.AssumeRolePolicyDocument = { ...policy, Statement: kept };
  }

  const memberRole = ownedRole(memberStack, names.authorBridgeRoleName);
  for (const [id, resource] of Object.entries(memberStack.template.Resources)) {
    if (id === memberRole.logicalId || resource.Type === 'AWS::CDK::Metadata') continue;
    const props = resource.Properties;
    if (resource.Type !== 'AWS::IAM::Policy' || !props || !isDeepStrictEqual(props.Roles, [{ Ref: memberRole.logicalId }]) ||
        Object.keys(props).some((key) => !['PolicyName', 'Roles', 'PolicyDocument'].includes(key))) throw new Error(`unexpected shared or unknown bridge policy resource: ${id}`);
  }
  const target = { ...bridge, action: 'deactivate' as const };
  const nextManifest = bridge.action === 'deactivate' ? undefined : parseInventoryManifest({ ...manifest,
    targets: manifest.targets!.map((entry) => entry.key === target.key ? target : entry),
  });
  const nextRoot = nextManifest && templateFingerprint(manifestTemplate(root.template, nextManifest));
  const [plan] = reconcileTargets({ manifest: { installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: memberStack.template }, freshTemplates: {} });
  const memberAfter = plan.template!;
  if (templateFingerprint(sourceAfter) !== approval.source.after || templateFingerprint(memberAfter) !== approval.member.after) {
    throw new Error('computed cutover changes do not match the approved after templates');
  }
  const guardSource = sourceState === 'before' ? bridgeChangeGuard(sourceStack, sourceAfter, 'source') : undefined;
  const guardMember = memberState === 'before' ? bridgeChangeGuard(memberStack, memberAfter, 'member') : undefined;

  if (memberState === 'before' || (recovery && sourceState === 'before')) {
    const continuity = await deps.verifyContinuity({ ...structuredClone(approval), bridgeArn, authorArn, deploymentArn });
    if (continuity !== 'not-needed' && continuity !== 'replacement-verified') throw new Error('bridge continuity or replacement is not verified');
    await checkMemberTrust(memberStack);
  }
  if (guardSource) {
    await checkSourceTrust(sourceStack);
    await deps.updateStack({ target: source, template: sourceAfter, expectedStackId: approval.source.stackId, expectedBefore: approval.source.before, guard: guardSource });
  }
  const appliedSource = await readStack(source, approval.source.stackId);
  if (templateFingerprint(appliedSource.template) !== approval.source.after) throw new Error('source cutover template does not match approved readback');
  await checkSourceTrust(appliedSource);
  if (guardMember) {
    await deps.updateStack({ target, template: memberAfter, expectedStackId: approval.member.stackId, expectedBefore: approval.member.before, guard: guardMember });
  }
  const applied = await readStack(bridge, approval.member.stackId);
  if (templateFingerprint(applied.template) !== approval.member.after) throw new Error('member bridge deactivation template did not apply');
  await checkMemberTrust(applied);
  await checkInventory();
  if (nextManifest) {
    await deps.persistInventory(nextManifest, expectedRoot);
    const recorded = await deps.loadInventory();
    if (!isDeepStrictEqual(parseInventoryManifest(recorded.manifest), nextManifest) ||
        templateFingerprint(checkRootIdentity(recorded.stacks[ROOT_INVENTORY_STACK]).template) !== nextRoot) {
      throw new Error('bridge deactivation checkpoint did not persist');
    }
  }
  return { target, stackId: applied.stackId, templateFingerprint: approval.member.after };
}
