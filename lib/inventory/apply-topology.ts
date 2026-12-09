import { isDeepStrictEqual } from 'node:util';
import { promoteOwned, registerPending, templateFingerprint } from './manifest.js';
import type { ReconciledTopology } from './reconcile.js';
import type { InventoryManifest, InventorySnapshot, OwnedStackSnapshot } from './types.js';
import { validateDeploymentOwnership, type DeploymentOwnership } from '../pipeline/deployment-ownership.js';

export interface InventoryTopologyDeps {
  loadInventory(): Promise<InventorySnapshot>;
  readStack(name: string): Promise<OwnedStackSnapshot | null>;
  persistInventory(next: InventoryManifest): Promise<void>;
  synthesize(inventory: InventorySnapshot): ReconciledTopology;
  deploy(input: { stackName: string; templateBody: string; tags: Record<string, string>; ownership: DeploymentOwnership }): Promise<void>;
}

/** Native per-stack checkpoints, not an organization-wide transaction. */
export async function applyInventoryTopology(deps: InventoryTopologyDeps): Promise<InventorySnapshot> {
  let live = await deps.loadInventory();
  // A process can die after native success but before promotion. Accept only
  // the exact recorded intent and verified physical bindings on recovery.
  const recovered = Object.entries(live.manifest.stacks).flatMap(([name, registration]) => {
    if (live.manifest.scpStates?.[name]?.pending) return []; // Only the SCP reconciler verifies live attachments and promotes this intent.
    const actual = live.stacks[name];
    return registration.template && actual && templateFingerprint(actual.template) === templateFingerprint(registration.template) &&
      registration.accountKeys.every((key) => !!live.accounts[key]?.accountId) ? [actual] : [];
  });
  if (recovered.length) {
    await deps.persistInventory(promoteOwned({ ...live.manifest, accounts: live.accounts }, recovered));
    live = await deps.loadInventory();
  }
  const desired = deps.synthesize(live);
  const changed = Object.fromEntries(Object.entries(desired.templates).filter(([name, template]) =>
    !live.stacks[name] || templateFingerprint(template) !== templateFingerprint(live.stacks[name].template)));
  const expectations = new Map<string, DeploymentOwnership>();
  // Owned-only discovery deliberately omits foreign stacks. Inspect every new
  // candidate before persisting intent, never treating a name as ownership.
  for (const name of Object.keys(changed)) {
    const actual = await deps.readStack(name);
    const registered = live.manifest.stacks[name];
    if (actual && !registered) throw new Error(`unregistered native topology collision: ${name}; refusing adoption`);
    if (actual && registered?.state === 'pending') throw new Error(`pending creation ${name} differs from verified creation intent: recovery required`);
    if (!actual && registered?.state === 'owned') throw new Error(`missing owned topology ${name}: recovery required`);
    const ownership = { installationId: live.manifest.installation.installationId,
      accountId: live.manifest.installation.managementAccountId, region: live.manifest.installation.homeRegion,
      expectedStackId: live.stacks[name]?.stackId ?? null };
    validateDeploymentOwnership(actual ? { StackId: actual.stackId, StackName: actual.stackName,
      Tags: Object.entries(actual.tags).map(([Key, Value]) => ({ Key, Value })) } : null, name, ownership);
    if (actual && (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(actual.status) ||
        templateFingerprint(actual.template) !== templateFingerprint(live.stacks[name].template))) {
      throw new Error(`native topology changed or unhealthy: ${name}; recovery required`);
    }
    expectations.set(name, ownership);
  }
  const identities = desired.identities.map((identity) => ({ ...identity,
    ...(live.accounts[identity.key]?.accountId ? { accountId: live.accounts[identity.key].accountId } : {}) }));
  const next = registerPending({ ...live.manifest, accounts: live.accounts }, changed, identities, desired.newProjectAccessStacks);
  if (!isDeepStrictEqual(next, live.manifest)) await deps.persistInventory(next);
  for (const [stackName, template] of Object.entries(changed)) {
    await deps.deploy({ stackName, templateBody: JSON.stringify(template),
      tags: { 'org-forge:installation': live.manifest.installation.installationId }, ownership: expectations.get(stackName)! });
    live = await deps.loadInventory();
    const actual = live.stacks[stackName];
    if (!actual || templateFingerprint(actual.template) !== templateFingerprint(template)) {
      throw new Error(`native topology ${stackName} did not apply its recorded template: recovery required`);
    }
    await deps.persistInventory(promoteOwned({ ...live.manifest, accounts: live.accounts }, [actual]));
  }
  return deps.loadInventory();
}
