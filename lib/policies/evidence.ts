import { isDeepStrictEqual } from 'node:util';
import { projectStackName } from '../config/names.js';
import type { OrganizationConfig } from '../config/schema.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { pendingScpCreate, type InventoryReader } from '../inventory/read-inventory.js';
import { ROOT_INVENTORY_STACK, type InstallationIdentity, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { isOptionalPolicyName, LEGACY_SCP_STACK, scpBundleStackName, SCP_CATALOG_PREFIX, type ScpTargetKey } from './scp-names.js';

export interface ScpHierarchy {
  rootId: string;
  scpEnabled: boolean;
  ous: { id: string; parentId: string; name: string }[];
  accounts: { id: string; parentId: string }[];
}
export interface ScpTarget { key: ScpTargetKey; id: string; parentId: string | null; accounts: readonly string[] }
export interface ScpPolicySummary { id: string; name: string; awsManaged: boolean }
export interface ScpOrgReaders {
  readHierarchy(installation: InstallationIdentity): Promise<ScpHierarchy>;
  listScpPolicies(installation: InstallationIdentity): Promise<ScpPolicySummary[]>;
  listPoliciesForTarget(targetId: string, installation: InstallationIdentity): Promise<ScpPolicySummary[]>;
  listTargetsForPolicy(policyId: string, installation: InstallationIdentity): Promise<string[]>;
  describePolicy(policyId: string, installation: InstallationIdentity): Promise<ScpPolicySummary & { document: Record<string, unknown> }>;
}
export interface ScpReaders extends ScpOrgReaders {
  readInventory(): Promise<InventorySnapshot>;
  readStack: InventoryReader['readStack'];
}
export interface ScpEvidence {
  inventory: InventorySnapshot;
  hierarchy: ScpHierarchy;
  targets: ReadonlyMap<ScpTargetKey, ScpTarget>;
  /** Only relevant parent/attachment scopes; not inferred effective permissions. */
  direct: ReadonlyMap<string, readonly string[]>;
  policies: ReadonlyMap<string, ScpPolicySummary>;
  observed: ReadonlyMap<string, { document: Record<string, unknown>; targets: readonly string[] }>;
}

const accountId = /^\d{12}$/;
export const rootIdPattern = /^r-[a-z0-9]{4,32}$/;
export const ouIdPattern = /^ou-[a-z0-9]{4,32}-[a-z0-9]{8,32}$/;
export const policyIdPattern = /^p-[a-zA-Z0-9_]{1,128}$/;
const OU = 'AWS::Organizations::OrganizationalUnit';
export function verifyScpStack(stack: OwnedStackSnapshot, name: string, binding: InstallationIdentity): void {
  const prefix = `arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${name}/`;
  if (stack.stackName !== name || !stack.stackId.startsWith(prefix) || !/^[a-zA-Z0-9-]+$/.test(stack.stackId.slice(prefix.length)) ||
      stack.tags['org-forge:installation'] !== binding.installationId || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status)) {
    throw new Error(`SCP native stack ownership or status mismatch: ${name}`);
  }
}

function retainedScopes(inventory: InventorySnapshot): Set<ScpTargetKey> {
  const keys = new Set<ScpTargetKey>();
  for (const [name, registration] of Object.entries(inventory.manifest.stacks)) {
    if (!name.startsWith(SCP_CATALOG_PREFIX)) continue;
    const template = inventory.stacks[name]?.template ?? registration.template;
    const key = (template?.Metadata?.OrgForgeScpCatalog as { key?: ScpTargetKey } | undefined)?.key;
    if (typeof key !== 'string' || (key !== 'root' && !/^project\/[a-z0-9][a-z0-9-]*$/.test(key)) || scpBundleStackName(key) !== name) {
      throw new Error(`missing native SCP scope binding for ${name}`);
    }
    keys.add(key);
  }
  return keys;
}

export function resolveScpTargets(config: OrganizationConfig, inventory: InventorySnapshot, live: ScpHierarchy): ReadonlyMap<ScpTargetKey, ScpTarget> {
  const binding = inventory.manifest.installation;
  if (config.organizationName !== binding.organizationName || config.homeRegion !== binding.homeRegion || !rootIdPattern.test(live.rootId)) {
    throw new Error('SCP hierarchy disagrees with native installation');
  }
  const nativeRoot = inventory.stacks[ROOT_INVENTORY_STACK];
  if (!nativeRoot || nativeRoot.outputs.RootId !== live.rootId) throw new Error('SCP root does not match the native root ID');
  verifyScpStack(nativeRoot, ROOT_INVENTORY_STACK, binding);
  const ous = new Map<string, ScpHierarchy['ous'][number]>();
  for (const ou of live.ous) {
    if (!ouIdPattern.test(ou.id) || !ou.id.startsWith(`ou-${live.rootId.slice(2)}-`) || !ou.name || ous.has(ou.id)) throw new Error('invalid or duplicate live OU');
    ous.set(ou.id, ou);
  }
  const chain = (parent: string) => {
    const ids = new Set<string>([live.rootId]);
    while (parent !== live.rootId) {
      const ou = ous.get(parent);
      if (!ou || ids.has(parent) || ids.size > 5) throw new Error('incomplete or cyclic SCP parent evidence');
      ids.add(parent);
      parent = ou.parentId;
    }
    return ids;
  };
  for (const ou of ous.values()) chain(ou.id);
  const members = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { id, parentId } of live.accounts) {
    if (!accountId.test(id) || seen.has(id)) throw new Error('invalid or duplicate live account');
    seen.add(id);
    for (const ancestor of chain(parentId)) {
      const list = members.get(ancestor) ?? [];
      list.push(id); members.set(ancestor, list);
    }
  }
  if (!seen.has(binding.managementAccountId)) throw new Error('incomplete SCP hierarchy: missing management account');
  const boundOu = (stack: OwnedStackSnapshot, logicalId: string, parentId: string) => {
    const resource = stack.template.Resources[logicalId];
    const actual = ous.get(stack.physicalIds[logicalId]);
    if (!actual || resource?.Type !== OU || actual.name !== resource.Properties?.Name || actual.parentId !== parentId ||
        resource.Properties?.ParentId !== parentId) throw new Error(`SCP native OU physical identity or parent mismatch: ${stack.stackName}`);
    return actual.id;
  };
  const ref = (nativeRoot.template.Outputs?.ApplicationsOuId as { Value?: { Ref?: string } } | undefined)?.Value?.Ref;
  const applications = ref && boundOu(nativeRoot, ref, live.rootId);
  if (!applications || nativeRoot.outputs.ApplicationsOuId !== applications) throw new Error('SCP requires the native Applications OU resource and output');
  const targets = new Map<ScpTargetKey, ScpTarget>([['root', { key: 'root', id: live.rootId, parentId: null, accounts: [...seen].sort() }]]);
  const keys = new Set([...retainedScopes(inventory), ...config.projects.map(({ key }): ScpTargetKey => `project/${key}`)]);
  const used = new Set([live.rootId, applications]);
  for (const targetKey of [...keys].sort()) {
    if (targetKey === 'root') continue;
    const key = targetKey.slice('project/'.length);
    const accountOwners = [...new Set(Object.values(inventory.accounts).filter((a) => a.projectKey === key).map((a) => a.stackName))];
    if (accountOwners.length > 1) throw new Error(`ambiguous native SCP project ownership: ${key}`);
    const name = accountOwners[0] ?? projectStackName(key);
    const registration = inventory.manifest.stacks[name];
    const stack = inventory.stacks[name];
    if (!registration && !stack && !accountOwners.length) continue; // New (or removed) scopes are handled by the plan.
    if (registration?.state === 'pending') {
      if (stack) {
        verifyScpStack(stack, name, binding);
        if (!registration.template || templateFingerprint(registration.template) !== templateFingerprint(stack.template)) {
          throw new Error(`pending project does not match its native creation intent: ${key}`);
        }
      }
      continue; // Ordinary topology reconciliation owns promotion; no SCPs for this OU yet.
    }
    if (registration?.state !== 'owned' || !stack) throw new Error(`missing verified owned project for SCP scope: ${key}`);
    verifyScpStack(stack, name, binding);
    const ids = Object.keys(stack.template.Resources).filter((id) => stack.template.Resources[id].Type === OU);
    if (ids.length !== 1) throw new Error(`SCP project requires one native OU resource: ${key}`);
    const id = boundOu(stack, ids[0], applications);
    if (used.has(id)) throw new Error(`duplicate SCP target binding: ${id}`);
    used.add(id);
    targets.set(targetKey, { key: targetKey, id, parentId: applications, accounts: (members.get(id) ?? []).sort() });
  }
  return targets;
}

export async function readScpEvidence(config: OrganizationConfig, readers: ScpReaders): Promise<ScpEvidence> {
  const inventory = await readers.readInventory();
  const installation = inventory.manifest.installation;
  const hierarchy = await readers.readHierarchy(installation);
  if (!hierarchy.scpEnabled) throw new Error('SCP policy type is not enabled on the verified root');
  const targets = resolveScpTargets(config, inventory, hierarchy);
  const stacks = [LEGACY_SCP_STACK, ...[...targets.keys()].map(scpBundleStackName)];
  for (const name of stacks) {
    const actual = await readers.readStack(name, pendingScpCreate(inventory.manifest, name));
    if (!isDeepStrictEqual(actual, inventory.stacks[name] ?? null)) throw new Error(`unregistered or changed native SCP stack: ${name}`);
  }
  const policies = new Map<string, ScpPolicySummary>();
  const names = new Set<string>();
  for (const summary of (await readers.listScpPolicies(installation)).sort((a, b) => a.id.localeCompare(b.id))) {
    if (policies.has(summary.id) || names.has(summary.name)) throw new Error(`duplicate SCP inventory: ${summary.name}`);
    names.add(summary.name); policies.set(summary.id, summary);
  }
  const ids = [...new Set([...targets.values()].flatMap(({ id, parentId }) => parentId ? [id, parentId] : [id]))].sort();
  const direct = new Map<string, string[]>();
  const relevant = new Set([...policies.values()].filter((p) => isOptionalPolicyName(p.name)).map((p) => p.id));
  for (const id of ids) {
    const directIds = new Set<string>();
    for (const summary of await readers.listPoliciesForTarget(id, installation)) {
      if (!isDeepStrictEqual(policies.get(summary.id), summary) || directIds.has(summary.id)) throw new Error(`SCP direct policy inventory disagrees for ${id}`);
      directIds.add(summary.id); relevant.add(summary.id);
    }
    if (!directIds.size) throw new Error(`no direct SCP evidence for ${id}`);
    direct.set(id, [...directIds].sort());
  }
  const allTargets = new Set([hierarchy.rootId, ...hierarchy.ous.map((ou) => ou.id), ...hierarchy.accounts.map((a) => a.id)]);
  const observed = new Map<string, ScpEvidence['observed'] extends ReadonlyMap<string, infer T> ? T : never>();
  for (const id of [...relevant].sort()) {
    const { document, ...summary } = await readers.describePolicy(id, installation);
    if (!isDeepStrictEqual(policies.get(id), summary)) throw new Error(`SCP description disagrees with inventory for ${id}`);
    const attached = (await readers.listTargetsForPolicy(id, installation)).sort();
    if (new Set(attached).size !== attached.length || attached.some((t) => !allTargets.has(t)) ||
        ids.some((t) => direct.get(t)!.includes(id) !== attached.includes(t))) throw new Error(`SCP attachment evidence disagrees for ${id}`);
    observed.set(id, { document, targets: attached });
  }
  return { inventory, hierarchy, targets, direct, policies, observed };
}
