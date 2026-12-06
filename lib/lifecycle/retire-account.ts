import { isDeepStrictEqual } from 'node:util';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { templateFingerprint } from '../inventory/manifest.js';
import type { DeploymentTarget } from '../pipeline/deployment-target.js';
import { retirementEvidence } from './retirement-preflight.js';
import type { BridgeCutoverDeps } from '../project-access/bridge-cutover.js';

export interface RetireOrgs {
  getCallerAccountId(): Promise<string>;
  getOrganizationId(): Promise<string>;
  listAccountIds(): Promise<string[]>;
  describeAccount(accountId: string): Promise<{ status: string }>;
  closeAccount(accountId: string): Promise<void>;
}
export interface RetireInput {
  accountId: string;
  confirmation: string;
  decommissioned: boolean;
  /** Operator has paused and drained grant and relevant bridge writers until closure is requested. */
  accessWritersStopped?: boolean;
  inventory: InventorySnapshot;
  activeAccountIds: string[];
}
export interface RetireDeps extends RetireOrgs {
  loadInventory(): Promise<InventorySnapshot>;
  persistInventory(next: InventoryManifest, expectedRootFingerprint: string): Promise<void>;
  readTarget(target: DeploymentTarget): Promise<OwnedStackSnapshot | null>;
  readRole?: BridgeCutoverDeps['readRole'];
  verifySettledAccess(accountId: string): Promise<void>;
}

/**
 * Explicit account closure. Refusals happen before any AWS call; closing is
 * never triggered by config removal. Closed accounts show CLOSED for up to
 * 90 days (Support-reopenable) before permanent removal.
 */
export async function retireAccount(deps: RetireDeps, input: RetireInput): Promise<'closure-requested' | 'already-requested' | 'already-closed'> {
  if (!/^\d{12}$/.test(input.accountId)) throw new Error('account ID must contain exactly 12 digits');
  if (input.confirmation !== input.accountId) {
    throw new Error(`confirmation '${input.confirmation}' does not match --account-id: retype the account ID to confirm closure`);
  }
  if (!input.inventory?.manifest || !input.inventory.accounts) throw new Error('native inventory authority is required for retirement');
  const manifest = parseInventoryManifest({ ...input.inventory.manifest, accounts: input.inventory.accounts });
  const accounts = Object.values(manifest.accounts);
  if (input.accountId === manifest.installation.managementAccountId || accounts.some((a) => a.accountId === input.accountId && a.kind === 'foundation')) {
    throw new Error(`account ${input.accountId} is protected: management and foundation accounts cannot be retired`);
  }
  const target = accounts.find((a) => a.accountId === input.accountId);
  if (!target || target.kind !== 'project') throw new Error('target is not an owned project account in native inventory');
  if (input.activeAccountIds.includes(input.accountId)) throw new Error('active project account cannot be retired: deactivate it first');
  if (!input.decommissioned) throw new Error('explicit decommissioning acknowledgement is required; it is not an automated workload check');
  if (!deps.loadInventory || !deps.persistInventory || !deps.readTarget) throw new Error('native retirement journal and target verification are required');
  if (await deps.getCallerAccountId() !== manifest.installation.managementAccountId) throw new Error('retirement requires the native management-account caller');
  if (await deps.getOrganizationId() !== manifest.installation.organizationId) throw new Error('retirement organization does not match native ownership');
  const fingerprint = (inventory: InventorySnapshot) => {
    const root = inventory.stacks[ROOT_INVENTORY_STACK];
    if (!root) throw new Error('native retirement root journal is missing');
    return templateFingerprint(root.template);
  };
  let expected = fingerprint(input.inventory); let live = await deps.loadInventory();
  const check = async () => {
    live = await deps.loadInventory();
    if (fingerprint(live) !== expected) throw new Error('retirement root changed concurrently: serialize writers and retry');
    parseInventoryManifest(live.manifest);
  };
  await check();
  if (!isDeepStrictEqual(live.accounts[target.key], target)) throw new Error('retirement account identity changed');
  const record = async (receipt: NonNullable<InventoryManifest['retirements']>[string]) => {
    await check();
    const next = parseInventoryManifest({ ...live.manifest, accounts: live.accounts, retirements: { ...live.manifest.retirements, [input.accountId]: receipt } });
    if (isDeepStrictEqual(next, live.manifest)) return;
    await deps.persistInventory(next, expected);
    live = await deps.loadInventory(); expected = fingerprint(live);
    if (!isDeepStrictEqual(live.manifest, next)) throw new Error('retirement journal did not persist its recorded intent');
  };
  let receipt = live.manifest.retirements?.[input.accountId];
  const member = (await deps.listAccountIds()).includes(input.accountId);
  if (!member && !receipt) {
    throw new Error(`account ${input.accountId} is not a member of the current organization: refusing retirement`);
  }
  const status = member ? (await deps.describeAccount(input.accountId)).status : 'NOT_IN_ORGANIZATION';
  if (['CLOSED', 'PENDING_CLOSURE', 'NOT_IN_ORGANIZATION'].includes(status)) {
    if (!receipt) throw new Error('unrecorded closure has no prior retirement intent: explicit recovery required');
    const state = status === 'PENDING_CLOSURE' ? 'closure-requested' : 'closed';
    await record({ ...receipt, state: receipt.state === 'closed' ? 'closed' : state });
    return state === 'closed' ? 'already-closed' : 'already-requested';
  }
  if (receipt?.state === 'closed') return 'already-closed';
  if (receipt?.state === 'closure-requested') return 'already-requested';
  if (status !== 'ACTIVE') throw new Error(`account state ${status || 'UNKNOWN'} is not eligible for retirement: inspect Organizations before retrying`);
  if (input.accessWritersStopped !== true) throw new Error('access writers must be stopped and drained before closing this account');
  if (!deps.verifySettledAccess) throw new Error('native pending and live access verification is required before closure');
  const evidence = await retirementEvidence(live, input.accountId, deps.readTarget, deps.readRole);
  if (receipt && !isDeepStrictEqual(receipt.targets, evidence)) throw new Error('retirement deactivation evidence changed: explicit recovery required');
  await deps.verifySettledAccess(input.accountId);
  receipt ??= { accountKey: target.key, state: 'pending', targets: evidence };
  await record(receipt);
  await check();
  await deps.closeAccount(input.accountId);
  await record({ ...receipt, state: 'closure-requested' });
  return 'closure-requested';
}
