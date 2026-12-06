import { isDeepStrictEqual } from 'node:util';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type CfnTemplate, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { promoteOwned, registerPending, templateFingerprint } from '../inventory/manifest.js';
import { reconcileTargets, deleteAssignmentStack } from './reconcile-targets.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import { deploymentTargetSchema, isLegacyProjectDeliveryTarget } from './deployment-target.js';
import { isAccountArchived, recoverRetirementReceipts } from '../lifecycle/retirement-state.js';

export interface DeploymentApplyDeps {
  loadInventory(): Promise<InventorySnapshot>;
  persistInventory(next: InventoryManifest): Promise<void>;
  readTarget(target: DeploymentTarget): Promise<OwnedStackSnapshot | null>;
  deployTarget(target: DeploymentTarget, template: CfnTemplate, expectedStackId: string | null): Promise<void>;
  deleteTarget(target: DeploymentTarget): Promise<void>;
  waitDeleted(target: DeploymentTarget): Promise<void>;
  bootstrapTarget?: (target: DeploymentTarget, template: CfnTemplate, allowCreate: boolean, expectedStackId: string | null) => Promise<void>;
  runningExecutions(target: DeploymentTarget, native: OwnedStackSnapshot): Promise<string[]>;
}

function validateNative(target: DeploymentTarget, native: OwnedStackSnapshot, installationId: string, deleting = false): void {
  const arn = native.stackId.split(':');
  if (native.stackName !== target.stackName || arn[2] !== 'cloudformation' || arn[3] !== target.region || arn[4] !== target.accountId ||
      !arn.slice(5).join(':').startsWith(`stack/${target.stackName}/`) || native.tags['org-forge:installation'] !== installationId) {
    throw new Error(`native target ownership disagrees: ${target.key}`);
  }
  if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(native.status) && !(deleting && native.status === 'DELETE_IN_PROGRESS')) {
    throw new Error(`native target ${target.key} is ${native.status}: inspect CloudFormation before retrying`);
  }
}

function order(target: DeploymentTarget): number {
  if (target.purpose === 'inventory') return -1;
  if (target.action === 'delete') return 0;
  if (target.action === 'deactivate') return target.purpose === 'pipeline' ? 10 : 11;
  if (target.kind === 'bootstrap') return 20;
  if (target.purpose === 'baseline') return 25;
  if (target.kind === 'management' && target.purpose === 'identity-resources') return 30;
  if (target.purpose === 'identity-resources') return 40;
  if (target.purpose === 'assignments') return target.kind === 'member' ? 50 : 60;
  if (target.purpose === 'pipeline') return 70;
  return 35;
}

/** A sequence of native per-stack transactions, never an aggregate success checkpoint. */
export async function applyDeploymentManifest(deps: DeploymentApplyDeps, input: {
  manifest: DeploymentManifest; freshTemplates: Record<string, CfnTemplate>; expectedRootFingerprint: string; allowSelfMutationBootstrap?: boolean;
}): Promise<DeploymentManifest> {
  let live = await deps.loadInventory();
  let expectedRoot = input.expectedRootFingerprint;
  const fingerprint = (inventory: InventorySnapshot) => templateFingerprint(inventory.stacks[ROOT_INVENTORY_STACK].template);
  const checkRoot = async () => {
    const current = await deps.loadInventory();
    if (fingerprint(current) !== expectedRoot) throw new Error('root ownership changed concurrently: serialize writers and retry');
    live = current;
  };
  await checkRoot();
  if (input.manifest.installationId !== live.manifest.installation.installationId) throw new Error('deployment installation identity mismatch');
  const knownAccounts = new Set([live.manifest.installation.managementAccountId, ...Object.values(live.accounts).flatMap((a) => a.accountId ? [a.accountId] : [])]);
  const keys = new Set<string>();
  for (const raw of input.manifest.targets) {
    const target = deploymentTargetSchema.parse(raw);
    if (isLegacyProjectDeliveryTarget(target) && target.action !== 'preserve') {
      throw new Error(`legacy project delivery target requires an approved source-first cutover: ${target.key}`);
    }
    if (isAccountArchived(live, target.accountId)) throw new Error(`retired account target is archived, not executable: ${target.key}`);
    const recorded = live.manifest.targets?.find((t) => t.key === target.key);
    if (recorded && recorded.updateOwner !== target.updateOwner) throw new Error(`native update owner changed for ${target.key}: explicit migration is required`);
    if (!knownAccounts.has(target.accountId) || (target.kind === 'management') !== (target.accountId === live.manifest.installation.managementAccountId)) {
      throw new Error(`target account is not authorized by native inventory: ${target.key}`);
    }
    if (keys.has(target.key)) throw new Error(`duplicate native deployment target: ${target.key}`);
    keys.add(target.key);
    if (target.purpose === 'inventory' && !['deploy', 'preserve'].includes(target.action)) throw new Error('account inventory cannot be deactivated or deleted');
  }
  const checkpoint = async (next: InventoryManifest) => {
    await checkRoot();
    const parsed = parseInventoryManifest(next);
    if (isDeepStrictEqual(parsed, live.manifest)) return;
    await deps.persistInventory(parsed);
    live = await deps.loadInventory(); expectedRoot = fingerprint(live);
  };
  const record = async (target: DeploymentTarget, state?: NonNullable<InventoryManifest['targetStates']>[string], native?: OwnedStackSnapshot) => {
    let next: InventoryManifest = { ...structuredClone(live.manifest), accounts: structuredClone(live.accounts) };
    next.targets = [...(next.targets ?? []).filter((t) => t.key !== target.key), ...(state ? [target] : [])];
    next.targetStates ??= {};
    if (state) next.targetStates[target.key] = state; else delete next.targetStates[target.key];
    if (target.kind === 'management' && target.stackName !== ROOT_INVENTORY_STACK) {
      if (!state) delete next.stacks[target.stackName];
      else if (state.state === 'deleting') next.stacks[target.stackName] = { state: 'deleting', accountKeys: [] };
      else if (state.template) next = registerPending(next, { [target.stackName]: state.template }, Object.values(next.accounts));
      else if (native) {
        next.stacks[target.stackName] ??= { state: 'pending', accountKeys: [], template: native.template };
        next = promoteOwned(next, [native]);
      }
    }
    await checkpoint(next);
  };
  const previous: Record<string, OwnedStackSnapshot> = {};
  const recovered = recoverRetirementReceipts(live);
  if (!isDeepStrictEqual(recovered, live.manifest)) await checkpoint(recovered);
  const abandoned: DeploymentTarget[] = [];
  const targets = input.manifest.targets;
  for (const target of targets) {
    const state = live.manifest.targetStates?.[target.key];
    const native = await deps.readTarget(target);
    if (!native) {
      if (isLegacyProjectDeliveryTarget(target)) throw new Error(`missing legacy project delivery target ${target.key}: inspect cutover state`);
      if (state?.state === 'owned') throw new Error(`missing owned native target ${target.key}: recovery required`);
      if (target.updateOwner === 'cdk-self-mutation' && !input.allowSelfMutationBootstrap) throw new Error('self-mutation pipeline creation requires explicit bootstrap; steady foundation reconciliation is not its update owner');
      if (target.action === 'preserve' || target.action === 'deactivate') {
        if (state?.state === 'pending') { abandoned.push(target); continue; }
        throw new Error(`missing prior owned target ${target.key}`);
      }
      continue;
    }
    validateNative(target, native, input.manifest.installationId, state?.state === 'deleting');
    const registeredManagement = target.kind === 'management' && (target.stackName === ROOT_INVENTORY_STACK || !!live.manifest.stacks[target.stackName]);
    if (!state && !registeredManagement) throw new Error(`unregistered existing native target ${target.key}: inspect ownership before adoption`);
    if (state?.template && templateFingerprint(state.template) !== templateFingerprint(native.template)) {
      if (state.state === 'pending' || state.previousFingerprint !== templateFingerprint(native.template)) {
        throw new Error(`native target differs from its pending intent ${target.key}: recovery required`);
      }
    }
    previous[target.key] = native;
  }
  const applicable = targets.filter((t) => !abandoned.some((a) => a.key === t.key));
  const recreating = applicable.filter((t) => live.manifest.targetStates?.[t.key]?.state === 'deleting' && t.action !== 'delete');
  if (recreating.some((t) => t.action !== 'deploy')) throw new Error('a recorded assignment deletion must finish before another lifecycle action');
  const firstPass = applicable.map((t) => recreating.some((r) => r.key === t.key) ? live.manifest.targets!.find((old) => old.key === t.key)! : t);
  const freshTemplates = { ...input.freshTemplates };
  for (const target of applicable) if (target.updateOwner === 'cdk-self-mutation' && previous[target.key]) {
    // A live, registered pipeline is now written only by its CDK self-mutation.
    // Pending intent was checked against native state above; never replace it
    // or a subsequent self-updated body with a separately generated blueprint.
    freshTemplates[target.key] = previous[target.key].template;
  }
  const plans = [
    ...reconcileTargets({ manifest: { ...input.manifest, targets: firstPass.filter((t) => t.purpose !== 'inventory') },
      previousTemplates: Object.fromEntries(Object.entries(previous).map(([key, native]) => [key, native.template])), freshTemplates }),
    ...applicable.filter((t) => t.purpose === 'inventory').map((target) => ({ target, template: previous[target.key]?.template })),
    ...reconcileTargets({ manifest: { ...input.manifest, targets: recreating }, previousTemplates: {}, freshTemplates: input.freshTemplates }),
  ];
  // Application work must finish before its stages, source or credentials can
  // disappear. Check the whole changed-pipeline batch before any mutation.
  for (const { target, template } of plans) {
    const native = previous[target.key];
    if (target.purpose === 'pipeline' && target.projectKey && native && target.action !== 'preserve' &&
        (!template || templateFingerprint(template) !== templateFingerprint(native.template))) {
      const running = await deps.runningExecutions(target, native);
      if (running.length) throw new Error(`app pipeline ${target.key} has running executions (${running.join(', ')}): wait for them to finish before retrying`);
    }
  }
  await checkRoot();
  const skipped = new Set(abandoned.map((t) => t.key));
  for (const target of abandoned) await record(target);
  for (const { target, template } of [...plans].sort((a, b) => order(a.target) - order(b.target))) {
    await checkRoot();
    let native = await deps.readTarget(target);
    if (target.purpose === 'inventory') {
      if (!native || !live.stacks[target.stackName]) throw new Error(`account topology must be applied before target ownership: ${target.key}`);
      validateNative(target, native, input.manifest.installationId);
      if (target.stackName !== ROOT_INVENTORY_STACK && templateFingerprint(native.template) !== templateFingerprint(previous[target.key].template)) {
        throw new Error(`native inventory target changed concurrently: ${target.key}`);
      }
      await record(target, { state: 'owned' }, native); continue;
    }
    const before = previous[target.key];
    if ((native === null) !== !before || native && before && templateFingerprint(native.template) !== templateFingerprint(before.template)) {
      throw new Error(`native target changed concurrently: ${target.key}`);
    }
    if (native) validateNative(target, native, input.manifest.installationId, target.action === 'delete' && live.manifest.targetStates?.[target.key]?.state === 'deleting');
    // The desired read-only action must not erase the recorded lifecycle action
    // or promote an interrupted legacy change to a completed retirement.
    if (isLegacyProjectDeliveryTarget(target)) continue;
    if (target.action === 'delete') {
      // Persist deletion intent before DeleteStack; missing deleting stacks are
      // recoverable, whereas missing owned inventory must always fail closed.
      if (native) {
        await record(target, { state: 'deleting' });
        if (native.status === 'DELETE_IN_PROGRESS') await deps.waitDeleted(target);
        else await deleteAssignmentStack({ delete: () => deps.deleteTarget(target), waitDeleted: () => deps.waitDeleted(target) }, target);
        if (await deps.readTarget(target)) throw new Error(`assignment deletion did not finish: ${target.key}`);
      }
      await record(target); delete previous[target.key]; continue;
    }
    if (!template) {
      skipped.add(target.key);
      if (live.manifest.targetStates?.[target.key]) await record(target);
      continue; // Never submit or verify a deliberately empty never-created stack.
    }
    const pending = live.manifest.targetStates?.[target.key];
    if (pending?.template && templateFingerprint(pending.template) !== templateFingerprint(template) &&
        (!native || templateFingerprint(native.template) !== templateFingerprint(pending.template))) {
      throw new Error(`conflicting pending native target intent ${target.key}: recover the recorded source first`);
    }
    const changed = !native || templateFingerprint(template) !== templateFingerprint(native.template);
    if (changed) {
      if (target.action === 'preserve') throw new Error(`preserved native target would change: ${target.key}`);
      await record(target, { state: native ? 'owned' : 'pending', template,
        ...(native ? { previousFingerprint: templateFingerprint(native.template) } : {}) });
    }
    if (changed || target.kind === 'bootstrap' && target.action === 'deploy') {
      if (target.kind === 'bootstrap') {
        if (!deps.bootstrapTarget) throw new Error('native toolkit bootstrap wiring missing');
        await deps.bootstrapTarget(target, template, !native, before?.stackId ?? null);
      } else await deps.deployTarget(target, template, before?.stackId ?? null);
      native = await deps.readTarget(target);
      if (!native || templateFingerprint(native.template) !== templateFingerprint(template)) throw new Error(`native target did not apply recorded intent: ${target.key}`);
      validateNative(target, native, input.manifest.installationId);
    }
    await record(target, { state: 'owned' }, native!);
  }
  return { ...input.manifest, targets: input.manifest.targets.filter((t) => !skipped.has(t.key)) };
}
