import type { CfnResource, CfnTemplate, InstallationIdentity, OwnedStackSnapshot } from '../inventory/types.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { SCP_DOCUMENT_BYTES, SCP_SLOT_LIMIT, type AppliedScpBundle, type ScpTargetDelta } from './bundles.js';
import { assertDenyDocument, canonicalScpJson, type ScpDocument } from './compiler.js';
import { listScps, renderScp } from './catalog/registry.js';
import { policyIdPattern, verifyScpStack, type ScpEvidence, type ScpTarget } from './evidence.js';
import { bundlePolicyName, isOptionalPolicyName, legacyPolicies, LEGACY_SCP_STACK, SCP_CATALOG_PREFIX, type ScpTargetKey } from './scp-names.js';
import type { LegacyScpName } from './catalog/contracts.js';
import { OUR_BASELINE_POLICY_NAME } from './scp-baseline.js';

export type NativeScpState = ReadonlyMap<ScpTargetKey, readonly AppliedScpBundle[]>;
const POLICY = 'AWS::Organizations::Policy';
const SCP = 'SERVICE_CONTROL_POLICY';
const SCPS = new Set<string>(listScps().map((d) => d.id));
type CatalogBinding = { version: 1; key: ScpTargetKey; targetId: string; installationId: string; slots: Record<string, AppliedScpBundle['controlSids']> };

function documentOf(resource: CfnResource): ScpDocument {
  const stored = resource.Properties?.Content;
  const doc: unknown = typeof stored === 'string' ? JSON.parse(stored) : stored;
  assertDenyDocument(doc);
  if (Buffer.byteLength(canonicalScpJson(doc), 'utf8') > SCP_DOCUMENT_BYTES) throw new Error('owned SCP document exceeds native policy size');
  return doc;
}
export function legacyScpId(resource: CfnResource): LegacyScpName | undefined {
  return (Object.keys(legacyPolicies) as LegacyScpName[]).find((id) => legacyPolicies[id].name === resource.Properties?.Name);
}
function wantsAttached(resource: CfnResource, targetId: string): boolean {
  const ids = resource.Properties?.TargetIds ?? [];
  if (!Array.isArray(ids) || ids.length > 1 || (ids.length === 1 && ids[0] !== targetId)) throw new Error('invalid native SCP attachment binding');
  return ids.length === 1;
}

function controlsOf(value: unknown, document: ScpDocument): Record<string, readonly string[]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid native SCP control-to-statement binding');
  const sids = new Set(document.Statement.map(({ Sid }) => Sid));
  const entries = Object.entries(value);
  for (const [id, group] of entries) {
    if (!SCPS.has(id) || !Array.isArray(group) || !group.length || group.some((sid) => typeof sid !== 'string' || !sids.delete(sid))) {
      throw new Error('invalid native SCP control-to-statement binding');
    }
  }
  if (sids.size) throw new Error('SCP slot contains an unregistered statement');
  return Object.fromEntries(entries);
}

export function readNativeScpState(evidence: ScpEvidence): NativeScpState {
  const { inventory, targets, policies, observed } = evidence;
  const binding = inventory.manifest.installation;
  const names = Object.keys(inventory.manifest.stacks).filter((name) => name === LEGACY_SCP_STACK || name.startsWith(SCP_CATALOG_PREFIX));
  if (inventory.stacks[LEGACY_SCP_STACK] && !names.includes(LEGACY_SCP_STACK)) throw new Error('unregistered native legacy SCP stack');
  const byTarget = new Map<ScpTargetKey, AppliedScpBundle[]>();
  const known = new Set<string>();
  for (const name of names.sort()) {
    const legacy = name === LEGACY_SCP_STACK;
    const registration = inventory.manifest.stacks[name];
    const receipt = inventory.manifest.scpStates?.[name];
    const native = inventory.stacks[name];
    const catalog = (native?.template ?? registration.template)?.Metadata?.OrgForgeScpCatalog as CatalogBinding | undefined;
    const target = targets.get(legacy ? 'root' : catalog?.key ?? 'root');
    if ((!legacy && (!receipt || !catalog || catalog.version !== 1 || catalog.installationId !== binding.installationId ||
        catalog.targetId !== target?.id)) || !target || (receipt && receipt.targetId !== target.id)) throw new Error(`SCP native target binding mismatch: ${name}`);
    if (receipt?.pending) {
      const actual = native ? templateFingerprint(native.template) : null;
      const intended = registration.template && templateFingerprint(registration.template);
      if (actual !== intended && actual !== receipt.pending.previousFingerprint) throw new Error(`unexpected native SCP state during recovery: ${name}`);
      if (receipt.stackId && native?.stackId !== receipt.stackId) throw new Error(`SCP stack was replaced after checkpoint: ${name}`);
    } else if (receipt && (!native || templateFingerprint(native.template) !== receipt.appliedFingerprint)) {
      throw new Error(`native SCP drift from last verified SCP state: ${name}; inspect recovery before proceeding`);
    }
    if (!native) {
      if (registration.state === 'owned' || registration.state === 'deleting') throw new Error(`missing owned SCP stack: ${name}`);
      continue;
    }
    verifyScpStack(native, name, binding);
    if (receipt?.stackId && native.stackId !== receipt.stackId) throw new Error(`SCP stack physical ID mismatch: ${name}`);
    const resources = Object.entries(native.template.Resources).filter(([, r]) => !legacy || r.Properties?.Name !== OUR_BASELINE_POLICY_NAME);
    const slots = new Set<number | LegacyScpName>();
    const pinned = new Set(Object.keys(receipt?.policyIds ?? {}));
    if (!legacy && (!resources.length || resources.length !== Object.keys(catalog?.slots ?? {}).length)) throw new Error(`SCP native slots and resources disagree: ${name}`);
    for (const [logicalId, resource] of resources) {
      const slot = legacy ? legacyScpId(resource) : /^ScpBundle[1-9][0-9]*$/.test(logicalId) ? Number(logicalId.slice(9)) : undefined;
      if (slot === undefined || slots.has(slot) || typeof slot === 'number' && slot > SCP_SLOT_LIMIT) throw new Error(`unexpected or duplicate native SCP slot: ${name}/${logicalId}`);
      slots.add(slot);
      const expectedName = typeof slot === 'number' ? bundlePolicyName(target.key, slot) : legacyPolicies[slot].name;
      const policyId = native.physicalIds[logicalId];
      const summary = policies.get(policyId);
      const actual = observed.get(policyId);
      const attached = wantsAttached(resource, target.id);
      const document = documentOf(resource);
      if (typeof slot === 'string' && canonicalScpJson(document.Statement) !== canonicalScpJson(renderScp(slot))) throw new Error(`legacy SCP document changed: ${expectedName}`);
      if (resource.Type !== POLICY || resource.Properties?.Type !== SCP || resource.Properties?.Name !== expectedName ||
          !policyId || !policyIdPattern.test(policyId) || known.has(policyId) || summary?.name !== expectedName || summary.awsManaged ||
          !actual || canonicalScpJson(actual.document) !== canonicalScpJson(document) ||
          canonicalScpJson(actual.targets) !== canonicalScpJson(attached ? [target.id] : []) ||
          evidence.direct.get(target.id)?.includes(policyId) !== attached ||
          (pinned.has(logicalId) && receipt?.policyIds[logicalId] !== policyId) ||
          (receipt && !receipt.pending && !pinned.has(logicalId))) throw new Error(`SCP ownership, policy body or attachment drift: ${name}/${logicalId}`);
      pinned.delete(logicalId); known.add(policyId);
      const controlSids = typeof slot === 'number' ? controlsOf(catalog?.slots[logicalId], document) : { [slot]: document.Statement.map(({ Sid }) => Sid) };
      const bundles = byTarget.get(target.key) ?? [];
      bundles.push({ targetKey: target.key, targetId: target.id, slot, policyId, logicalId, document, attached, controlSids });
      byTarget.set(target.key, bundles);
    }
    if (pinned.size) throw new Error(`owned SCP policy IDs missing from ${name}`);
  }
  for (const summary of policies.values()) if (isOptionalPolicyName(summary.name) && !known.has(summary.id)) {
    throw new Error(`unmanaged SCP name collision: ${summary.name}; refusing adoption`);
  }
  return byTarget;
}

function policyResource(bundle: AppliedScpBundle, target: ScpTarget, prior?: CfnResource): CfnResource {
  const { slot, attached, document } = bundle;
  return { ...prior, Type: POLICY, DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
    Properties: { ...prior?.Properties, Type: SCP, Name: typeof slot === 'number' ? bundlePolicyName(target.key, slot) : legacyPolicies[slot].name,
      Description: prior?.Properties?.Description ?? (typeof slot === 'number' ? 'Org Forge opt-in catalog policy bundle' : legacyPolicies[slot].description),
      TargetIds: attached ? [target.id] : [], Content: typeof slot === 'number' ? canonicalScpJson(document) : prior?.Properties?.Content ?? document } };
}

export function renderScpStack(delta: ScpTargetDelta, binding: InstallationIdentity): CfnTemplate | undefined {
  const bundles = delta.after.filter((b) => typeof b.slot === 'number');
  if (!bundles.length) return undefined;
  return { Resources: Object.fromEntries(bundles.map((b) => [b.logicalId, policyResource(b, delta.target)])), Metadata: { OrgForgeScpCatalog: {
    version: 1, key: delta.target.key, targetId: delta.target.id, installationId: binding.installationId,
    slots: Object.fromEntries(bundles.map((b) => [b.logicalId, b.controlSids])),
  } satisfies CatalogBinding } };
}

/** Keeps the original baseline body and all original logical bindings; never removes a legacy resource. */
export function projectLegacyScps(template: CfnTemplate, delta: ScpTargetDelta | undefined, prior: OwnedStackSnapshot | undefined): CfnTemplate {
  const result = structuredClone(template);
  for (const [logical, resource] of Object.entries(prior?.template.Resources ?? {})) if (legacyScpId(resource)) {
    if (Object.hasOwn(result.Resources, logical)) throw new Error(`legacy SCP logical ID collision: ${logical}`);
    result.Resources[logical] = structuredClone(resource);
  }
  for (const { after: bundle } of delta?.ops ?? []) if (typeof bundle.slot === 'string') {
    if (Object.hasOwn(result.Resources, bundle.logicalId) && legacyScpId(result.Resources[bundle.logicalId]) !== bundle.slot) {
      throw new Error(`legacy SCP logical ID collision: ${bundle.logicalId}`);
    }
    result.Resources[bundle.logicalId] = policyResource(bundle, delta!.target, result.Resources[bundle.logicalId]);
  }
  return result;
}
