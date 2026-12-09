import { canonicalScpJson, assertDenyDocument, type CompiledScpTarget, type ScpDocument, type ScpGroup } from './compiler.js';
import { legacyPolicies, type ScpTargetKey } from './scp-names.js';
import type { LegacyScpName } from './catalog/contracts.js';

export const SCP_DOCUMENT_BYTES = 5_120;
export const SCP_DIRECT_LIMIT = 10;
export const SCP_ORG_LIMIT = 10_000;
/** Also bounds the sum of retained documents in the scope's native template. */
export const SCP_SLOT_LIMIT = 10;
export interface AppliedScpBundle {
  targetKey: ScpTargetKey;
  targetId: string;
  slot: number | LegacyScpName;
  policyId?: string;
  logicalId: string;
  document: ScpDocument;
  controlSids: Record<string, readonly string[]>;
  attached: boolean;
}
export interface ScpQuotaEvidence {
  directIds: readonly string[];
  totalPolicies: number;
  directLimit?: number;
  policyLimit?: number;
}
export interface ScpTargetDelta {
  target: CompiledScpTarget['target'];
  before: readonly AppliedScpBundle[];
  after: readonly AppliedScpBundle[];
  ops: { before?: AppliedScpBundle; after: AppliedScpBundle }[];
  counts: { direct: number; final: number; peak: number; created: number; total: number; headroom: number };
}

function documentFor(groups: readonly ScpGroup[]): ScpDocument {
  return { Version: '2012-10-17', Statement: [...groups].sort((a, b) => a.controlId.localeCompare(b.controlId)).flatMap((g) => g.statements) };
}
function fits(groups: readonly ScpGroup[]) {
  return Buffer.byteLength(canonicalScpJson(documentFor(groups)), 'utf8') <= SCP_DOCUMENT_BYTES;
}
const bundleOrder = (a: AppliedScpBundle, b: AppliedScpBundle) => typeof a.slot === 'number' && typeof b.slot === 'number'
  ? a.slot - b.slot : String(a.slot).localeCompare(String(b.slot));

export function packScpTarget(input: { compiled: CompiledScpTarget; before: readonly AppliedScpBundle[]; usage: ScpQuotaEvidence }): ScpTargetDelta {
  const { compiled: { target, groups, legacyRoot }, usage } = input;
  const before = [...input.before].sort(bundleOrder);
  const slots = new Map<AppliedScpBundle['slot'], AppliedScpBundle>();
  const physical = new Set<string>();
  const attached = new Set(usage.directIds);
  if (attached.size !== usage.directIds.length || !Number.isSafeInteger(usage.totalPolicies) || usage.totalPolicies < attached.size) {
    throw new Error('invalid SCP quota inventory');
  }
  for (const bundle of before) {
    if (bundle.targetKey !== target.key || bundle.targetId !== target.id || slots.has(bundle.slot) || !bundle.policyId || physical.has(bundle.policyId) ||
        bundle.attached !== attached.has(bundle.policyId) || (typeof bundle.slot === 'number' &&
        (!Number.isSafeInteger(bundle.slot) || bundle.slot < 1 || bundle.slot > SCP_SLOT_LIMIT))) throw new Error(`invalid ownership or SCP target scope: ${target.key}`);
    slots.set(bundle.slot, bundle); physical.add(bundle.policyId);
  }
  const all = [...groups, ...legacyRoot];
  if (all.length) assertDenyDocument(documentFor(all));
  for (const group of all) if (!group.statements.length || !fits([group])) throw new Error(`SCP control ${group.controlId} cannot fit within 5,120 bytes`);
  const assignments = new Map<number, ScpGroup[]>(before.flatMap(({ slot }) => typeof slot === 'number' ? [[slot, []]] : []));
  const ordered = [...groups].sort((a, b) => a.controlId.localeCompare(b.controlId));
  const assigned = new Set<ScpGroup>();
  // Attached slots win over historical detached copies of the same statement group.
  for (const old of [...before].sort((a, b) => Number(b.attached) - Number(a.attached) || bundleOrder(a, b))) {
    if (typeof old.slot !== 'number') continue;
    const resident = assignments.get(old.slot)!;
    for (const group of ordered) {
      if (Object.hasOwn(old.controlSids, group.controlId) && !assigned.has(group) && fits([...resident, group])) {
        resident.push(group); assigned.add(group);
      }
    }
  }
  for (const group of ordered.filter((g) => !assigned.has(g))) {
    const available = [...assignments.keys()].sort((a, b) => a - b).find((slot) => fits([...assignments.get(slot)!, group]));
    if (available !== undefined) { assignments.get(available)!.push(group); continue; }
    let slot = 1;
    while (assignments.has(slot)) slot++;
    if (slot > SCP_SLOT_LIMIT) throw new Error(`SCP native slots exhausted at ${target.key}`);
    assignments.set(slot, [group]);
  }
  const afterMap = new Map(before.map((b) => [b.slot, { ...b, attached: false }]));
  const stage = (slot: AppliedScpBundle['slot'], wanted: readonly ScpGroup[]) => {
    const old = slots.get(slot);
    afterMap.set(slot, { targetKey: target.key, targetId: target.id, slot, ...(old?.policyId ? { policyId: old.policyId } : {}),
      logicalId: old?.logicalId ?? (typeof slot === 'number' ? `ScpBundle${slot}` : legacyPolicies[slot].logicalId),
      document: documentFor(wanted), controlSids: Object.fromEntries(wanted.map((g) => [g.controlId, g.statements.map(({ Sid }) => Sid)])), attached: true });
  };
  for (const [slot, resident] of assignments) if (resident.length) stage(slot, resident);
  for (const group of legacyRoot) stage(group.controlId, [group]);
  const after = [...afterMap.values()].sort(bundleOrder);
  const ops = after.flatMap((bundle) => {
    const previous = slots.get(bundle.slot);
    return !previous || canonicalScpJson(previous) !== canonicalScpJson(bundle) ? [{ ...(previous ? { before: previous } : {}), after: bundle }] : [];
  });
  const direct = attached.size;
  const adds = ops.filter((op) => op.after.attached && !op.before?.attached).length;
  const removes = ops.filter((op) => op.before?.attached && !op.after.attached).length;
  const created = ops.filter((op) => !op.before).length;
  const peak = direct + adds;
  const final = peak - removes;
  const total = usage.totalPolicies + created;
  const directLimit = Math.min(SCP_DIRECT_LIMIT, usage.directLimit ?? SCP_DIRECT_LIMIT);
  const policyLimit = Math.min(SCP_ORG_LIMIT, usage.policyLimit ?? SCP_ORG_LIMIT);
  if (removes && direct - removes < 1) throw new Error(`SCP transition would detach the last direct policy at ${target.key}`);
  if (peak > directLimit) throw new Error(`SCP peak attachment count ${peak} exceeds ${directLimit} at ${target.key} (final ${final})`);
  if (total > policyLimit) throw new Error(`SCP policy count ${total} exceeds ${policyLimit} in the organization`);
  return { target, before, after, ops, counts: { direct, final, peak, created, total, headroom: directLimit - peak } };
}
