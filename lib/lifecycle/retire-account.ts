import { parseInventoryManifest, type InventorySnapshot } from '../inventory/types.js';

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
  inventory: InventorySnapshot;
  activeAccountIds: string[];
}

/**
 * Explicit account closure. Refusals happen before any AWS call; closing is
 * never triggered by config removal. Closed accounts show CLOSED for up to
 * 90 days (Support-reopenable) before permanent removal.
 */
export async function retireAccount(deps: RetireOrgs, input: RetireInput): Promise<'closure-requested' | 'already-requested' | 'already-closed'> {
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
  if (await deps.getCallerAccountId() !== manifest.installation.managementAccountId) throw new Error('retirement requires the native management-account caller');
  if (await deps.getOrganizationId() !== manifest.installation.organizationId) throw new Error('retirement organization does not match native ownership');
  if (!(await deps.listAccountIds()).includes(input.accountId)) {
    throw new Error(`account ${input.accountId} is not a member of the current organization: refusing retirement`);
  }
  const { status } = await deps.describeAccount(input.accountId);
  if (status === 'CLOSED') return 'already-closed';
  if (status === 'PENDING_CLOSURE') return 'already-requested';
  if (status !== 'ACTIVE') throw new Error(`account state ${status || 'UNKNOWN'} is not eligible for retirement: inspect Organizations before retrying`);
  await deps.closeAccount(input.accountId);
  return 'closure-requested';
}
