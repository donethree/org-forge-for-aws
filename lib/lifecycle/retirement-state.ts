import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot } from '../inventory/types.js';

const closingStates = new Set(['PENDING_CLOSURE', 'CLOSED', 'NOT_IN_ORGANIZATION']);

/** Access errors alone never authorize archiving; an explicit receipt is required. */
export function isAccountArchived(inventory: InventorySnapshot, accountId: string): boolean {
  const receipt = inventory.manifest.retirements?.[accountId];
  if (!receipt) return false;
  parseInventoryManifest(inventory.manifest);
  return receipt.state !== 'pending' || closingStates.has(inventory.accountStates?.[accountId] ?? '');
}

/** Recover success-before-result-checkpoint using management-side evidence only. */
export function recoverRetirementReceipts(inventory: InventorySnapshot): InventoryManifest {
  const next = parseInventoryManifest(inventory.manifest);
  for (const [id, receipt] of Object.entries(next.retirements ?? {})) {
    const state = inventory.accountStates?.[id];
    if (state === 'CLOSED' || state === 'NOT_IN_ORGANIZATION') receipt.state = 'closed';
    else if (state === 'PENDING_CLOSURE' && receipt.state === 'pending') receipt.state = 'closure-requested';
  }
  return next;
}
