import type { ResourceChange } from '@aws-sdk/client-cloudformation';
import type { OrganizationConfig } from '../config/schema.js';
import { manifestTemplate, promoteOwned, registerPending, templateFingerprint } from '../inventory/manifest.js';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type CfnTemplate, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { canonicalScpJson } from './compiler.js';
import { verifyScpStack, type ScpEvidence } from './evidence.js';
import { legacyScpId, readNativeScpState } from './native-policy-state.js';
import { buildScpPlan, scpFingerprint, type ScpStackDelta } from './plan.js';
import { isOptionalPolicyName, LEGACY_SCP_STACK, SCP_CATALOG_PREFIX, scpBundleStackName } from './scp-names.js';

type ScpInput = Omit<Parameters<typeof buildScpPlan>[0], 'evidence'> & { baselinePolicyId?: string };
export interface ScpApplyDeps {
  readEvidence(): Promise<ScpEvidence>;
  readRoot(): Promise<OwnedStackSnapshot | null>;
  persistInventory(manifest: InventoryManifest): Promise<void>;
  deploy(change: ScpStackDelta, evidence: ScpEvidence, beforeExecute: () => Promise<void>): Promise<void>;
  report?(message: string): void;
}

export function hasOptionalScps(config: OrganizationConfig, inventory: InventorySnapshot): boolean {
  return !!(config.security.scps.length || config.projects.some((p) => p.scps.length) ||
    Object.keys(inventory.manifest.scpStates ?? {}).length ||
    Object.keys(inventory.manifest.stacks).some((n) => n.startsWith(SCP_CATALOG_PREFIX)) ||
    Object.values(inventory.stacks[LEGACY_SCP_STACK]?.template.Resources ?? {}).some(legacyScpId) ||
    Object.values(inventory.manifest.stacks[LEGACY_SCP_STACK]?.template?.Resources ?? {}).some(legacyScpId));
}

/** Change sets may only add expected slots or update their existing physical IDs in place. */
export function guardScpChanges(before: CfnTemplate, after: CfnTemplate, physicalIds: Record<string, string>) {
  if (Object.keys(before.Resources).some((id) => !Object.hasOwn(after.Resources, id))) throw new Error('unsafe SCP template removal');
  const expected = new Set(Object.keys(after.Resources).filter((id) => canonicalScpJson(before.Resources[id] ?? null) !== canonicalScpJson(after.Resources[id])));
  return (changes: readonly ResourceChange[]) => {
    const seen = new Set<string>();
    for (const ch of changes) {
      const id = ch.LogicalResourceId;
      if (!id || !expected.has(id) || seen.has(id) || ch.ResourceType !== 'AWS::Organizations::Policy' ||
          (Object.hasOwn(before.Resources, id) ? ch.Action !== 'Modify' || ch.Replacement !== 'False' ||
            ch.PhysicalResourceId !== physicalIds[id] : ch.Action !== 'Add')) throw new Error('unsafe SCP change set; refusing removal, replacement or unrelated changes');
      seen.add(id);
    }
    if (seen.size !== expected.size) throw new Error('incomplete SCP change set');
  };
}

const stateFor = (evidence: ScpEvidence, inventory: InventorySnapshot) => ({ ...evidence, inventory });
const manifestOf = ({ inventory }: ScpEvidence) => ({ ...inventory.manifest, accounts: inventory.accounts });
const rootOf = ({ inventory }: ScpEvidence) => inventory.stacks[ROOT_INVENTORY_STACK].template;

function pendingManifest(evidence: ScpEvidence, change: ScpStackDelta): InventoryManifest {
  const { stackName, stackId, target, before, template, priorFingerprint } = change;
  const next = registerPending(manifestOf(evidence), { [stackName]: template }, []);
  next.scpStates ??= {};
  next.scpStates[stackName] = { targetId: target.id, stackId, appliedFingerprint: priorFingerprint, policyIds: Object.fromEntries(before.map((b) => [b.logicalId, b.policyId!])),
    pending: { previousFingerprint: priorFingerprint } };
  return parseInventoryManifest(next);
}

function completeManifest(evidence: ScpEvidence, name: string): InventoryManifest {
  const record = evidence.inventory.manifest.scpStates?.[name];
  const template = evidence.inventory.manifest.stacks[name]?.template;
  const snapshot = evidence.inventory.stacks[name];
  if (!record?.pending || !snapshot || !template || templateFingerprint(template) !== templateFingerprint(snapshot.template)) {
    throw new Error(`SCP ${name} lacks exact applied native intent; inspect recovery before continuing`);
  }
  const key = name === LEGACY_SCP_STACK ? 'root' : [...evidence.targets.keys()].find((k) => scpBundleStackName(k) === name);
  const bundles = key && readNativeScpState(evidence).get(key)?.filter((b) => (typeof b.slot === 'string') === (name === LEGACY_SCP_STACK));
  if (!bundles || !bundles.length) throw new Error(`SCP ${name} lacks verified policy and attachment readback`);
  // Keep the manifest parseable at both boundaries: promoteOwned removes the native intent.
  const promoted = promoteOwned({ ...manifestOf(evidence), scpStates: Object.fromEntries(Object.entries(evidence.inventory.manifest.scpStates ?? {}).filter(([n]) => n !== name)) }, [snapshot]);
  promoted.scpStates![name] = { targetId: record.targetId, stackId: snapshot.stackId, appliedFingerprint: templateFingerprint(snapshot.template),
    policyIds: Object.fromEntries(bundles.map((b) => [b.logicalId, b.policyId!])) };
  return parseInventoryManifest(promoted);
}

function evidenceStamp(evidence: ScpEvidence, except?: ScpStackDelta): string {
  const sorted = <T>(items: Iterable<[string, T]>) => [...items].sort(([a], [b]) => a.localeCompare(b));
  const exceptIds = new Set(except?.after.map((b) => evidence.inventory.stacks[except.stackName]?.physicalIds[b.logicalId]).filter(Boolean));
  const hierarchy = evidence.hierarchy;
  const ordered = <T extends { id: string }>(list: T[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  return scpFingerprint({ installation: evidence.inventory.manifest.installation,
    hierarchy: { ...hierarchy, accounts: ordered(hierarchy.accounts), ous: ordered(hierarchy.ous) }, targets: sorted(evidence.targets),
    direct: sorted(evidence.direct).map(([id, ids]) => [id, ids.filter((p) => !exceptIds.has(p)).sort()]),
    policies: sorted(evidence.policies).filter(([id]) => !exceptIds.has(id)),
    observed: sorted(evidence.observed).filter(([id]) => !exceptIds.has(id)),
    native: sorted(Object.entries(evidence.inventory.stacks).filter(([name, stack]) => name !== except?.stackName && name !== ROOT_INVENTORY_STACK)
      .map(([name, stack]) => [name, { stackId: stack.stackId, physicalIds: stack.physicalIds, template: templateFingerprint(stack.template) }] as const)
      .map(([name, proof]) => [name, proof])),
  });
}

function preflightCapacity(evidence: ScpEvidence, changes: ScpStackDelta[]) {
  let inventory = structuredClone(evidence.inventory);
  for (const change of changes) {
    const next = pendingManifest(stateFor(evidence, inventory), change);
    manifestTemplate(rootOf(evidence), next);
    delete next.stacks[change.stackName].template;
    next.stacks[change.stackName].state = 'owned';
    // Reserve room for the documented maximum AWS policy ID, not an optimistic placeholder.
    const stackId = change.stackId ?? `arn:aws:cloudformation:${next.installation.homeRegion}:${next.installation.managementAccountId}:stack/${change.stackName}/${'x'.repeat(36)}`;
    next.scpStates![change.stackName] = { stackId, targetId: change.target.id, appliedFingerprint: templateFingerprint(change.template), policyIds: Object.fromEntries(change.after.map((b, index) => [b.logicalId,
      b.policyId ?? `p-${scpFingerprint([change.stackName, index]).repeat(2)}`])) };
    manifestTemplate(rootOf(evidence), next);
    inventory = { ...inventory, manifest: next };
  }
}

export async function reconcileScps(input: ScpInput, deps: ScpApplyDeps, approvedReconcile: boolean): Promise<InventorySnapshot> {
  let live = await deps.readEvidence();
  const planOf = (evidence: ScpEvidence) => buildScpPlan({ ...input, evidence });
  let plan = planOf(live);
  const pending = Object.entries(live.inventory.manifest.scpStates ?? {}).filter(([, r]) => r.pending).map(([name]) => name);
  if (pending.length > 1) throw new Error('ambiguous pending SCP ownership; inspect recovery');
  if (!approvedReconcile && (pending.length || plan.changes.length)) throw new Error('optional SCP changes require the existing approved Reconcile action; no changes made');
  for (const name of pending) {
    const snapshot = live.inventory.stacks[name];
    const intent = live.inventory.manifest.stacks[name].template!;
    if (snapshot && templateFingerprint(snapshot.template) === templateFingerprint(intent)) {
      await deps.persistInventory(completeManifest(live, name));
      live = await deps.readEvidence(); plan = planOf(live);
    } else if (plan.changes[0]?.stackName !== name || templateFingerprint(plan.changes[0].template) !== templateFingerprint(intent)) {
      throw new Error(`pending SCP intent differs for ${name}; reconcile the recorded source or inspect recovery`);
    }
  }
  if (plan.changes.length && (!input.baselinePolicyId || !live.direct.get(plan.rootId)?.includes(input.baselinePolicyId))) {
    throw new Error('reconcile the existing baseline at the root before applying optional SCP changes');
  }
  preflightCapacity(live, plan.changes);
  for (const warning of plan.warnings) deps.report?.(warning);
  for (const entry of plan.impact.pending) deps.report?.(`${entry.key}: ${entry.detail}`);
  const remaining = plan.changes.map((c) => c.fingerprint);
  for (const change of plan.changes) {
    const expected = evidenceStamp(live);
    const before = await deps.readEvidence();
    if (evidenceStamp(before) !== expected || canonicalScpJson(planOf(before).changes.map((c) => c.fingerprint)) !== canonicalScpJson(remaining)) {
      throw new Error(`SCP evidence drift before ${change.stackName}; no policy write attempted`);
    }
    if (!before.inventory.manifest.scpStates?.[change.stackName]?.pending) await deps.persistInventory(pendingManifest(before, change));
    const armed = await deps.readEvidence();
    const recorded = armed.inventory.manifest.stacks[change.stackName]?.template;
    if (evidenceStamp(armed) !== expected || !armed.inventory.manifest.scpStates?.[change.stackName]?.pending || !recorded ||
        templateFingerprint(recorded) !== templateFingerprint(change.template)) throw new Error(`SCP checkpoint or evidence drift at ${change.stackName}`);
    const { counts } = plan.targets.find((t) => t.target.key === change.target.key)!;
    deps.report?.(`SCP ${change.target.key} (${change.target.id}): ${change.target.accounts.length} descendant accounts, direct attachments ${counts.direct} → ${counts.final} (peak ${counts.peak})`);
    const rootCheckpoint = templateFingerprint(rootOf(armed));
    const manifestCheckpoint = scpFingerprint(armed.inventory.manifest);
    await deps.deploy(change, armed, async () => {
      const final = await deps.readEvidence();
      if (evidenceStamp(final) !== expected || templateFingerprint(rootOf(final)) !== rootCheckpoint ||
          scpFingerprint(final.inventory.manifest) !== manifestCheckpoint) throw new Error(`SCP checkpoint or evidence drift before executing ${change.stackName}`);
      const root = await deps.readRoot();
      if (!root || root.stackId !== armed.inventory.stacks[ROOT_INVENTORY_STACK].stackId || templateFingerprint(root.template) !== rootCheckpoint) {
        throw new Error(`SCP root checkpoint drift before executing ${change.stackName}`);
      }
      verifyScpStack(root, ROOT_INVENTORY_STACK, armed.inventory.manifest.installation);
    });
    const applied = await deps.readEvidence();
    if (evidenceStamp(applied, change) !== evidenceStamp(armed, change)) throw new Error(`unrelated Organizations or native drift during SCP apply at ${change.stackName}; inspect recovery`);
    await deps.persistInventory(completeManifest(applied, change.stackName));
    live = await deps.readEvidence();
    if (evidenceStamp(live) !== evidenceStamp(applied)) throw new Error('SCP evidence drift after native promotion');
    remaining.shift();
  }
  return live.inventory;
}

export function hasReservedScpName(policies: readonly { Name?: string }[]): boolean {
  return policies.some((p) => p.Name && isOptionalPolicyName(p.Name));
}
