import { isDeepStrictEqual } from 'node:util';
import { promoteOwned, registerPending, templateFingerprint } from './manifest.js';
import type { ReconciledTopology } from './reconcile.js';
import type { InventoryManifest, InventorySnapshot } from './types.js';

export interface InventoryTopologyDeps {
  loadInventory(): Promise<InventorySnapshot>;
  persistInventory(next: InventoryManifest): Promise<void>;
  synthesize(inventory: InventorySnapshot): ReconciledTopology;
  deploy(input: { stackName: string; templateBody: string; tags: Record<string, string> }): Promise<void>;
}

/** Native per-stack checkpoints, not an organization-wide transaction. */
export async function applyInventoryTopology(deps: InventoryTopologyDeps): Promise<InventorySnapshot> {
  let live = await deps.loadInventory();
  // A process can die after native success but before promotion. Accept only
  // the exact recorded intent and verified physical bindings on recovery.
  const recovered = Object.entries(live.manifest.stacks).flatMap(([name, registration]) => {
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
  const identities = desired.identities.map((identity) => ({ ...identity,
    ...(live.accounts[identity.key]?.accountId ? { accountId: live.accounts[identity.key].accountId } : {}) }));
  const next = registerPending({ ...live.manifest, accounts: live.accounts }, changed, identities);
  if (!isDeepStrictEqual(next, live.manifest)) await deps.persistInventory(next);
  for (const [stackName, template] of Object.entries(changed)) {
    await deps.deploy({ stackName, templateBody: JSON.stringify(template),
      tags: { 'org-forge:installation': live.manifest.installation.installationId } });
    live = await deps.loadInventory();
    const actual = live.stacks[stackName];
    if (!actual || templateFingerprint(actual.template) !== templateFingerprint(template)) {
      throw new Error(`native topology ${stackName} did not apply its recorded template: recovery required`);
    }
    await deps.persistInventory(promoteOwned({ ...live.manifest, accounts: live.accounts }, [actual]));
  }
  return deps.loadInventory();
}
