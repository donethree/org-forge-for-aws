import { isDeepStrictEqual } from 'node:util';
import type { ImportBinding, ImportedAccountDeclaration } from './contracts.js';
import { assertReceiptTransition, importRootIdSchema, type ImportReceipt, type LegacyImportReceipt, type SharedPlacement } from './inventory.js';
import { assertLiveSharedOu, resolveRootOu, type RootOu } from './shared-placement.js';

export type SharedOuLookup = { state: 'absent' | 'pending' } | { state: 'applied'; placement: SharedPlacement };

export interface ImportEligibilityDeps {
  readOrganization(): Promise<{ Id?: string; MasterAccountId?: string; FeatureSet?: string } | undefined>;
  readAccount(id: string): Promise<{ Id?: string; Name?: string; State?: string; JoinedMethod?: string } | undefined>;
  readParent(id: string): Promise<string>;
  listChildOus(rootId: string): Promise<RootOu[]>;
  listOuAccounts(ouId: string): Promise<string[]>;
  readSharedOu(rootId: string, ouName: string): Promise<SharedOuLookup>;
}
export interface ImportEligibilityInput {
  binding: ImportBinding;
  rootId: string;
  declaration: ImportedAccountDeclaration;
  reservedIds: ReadonlySet<string>;
  protectedOuIds: ReadonlySet<string>;
  receipts: readonly ImportReceipt[];
}
type Destination = { kind: 'recorded'; receipt: ImportReceipt } | { kind: 'reuse'; placement: SharedPlacement } | { kind: 'create'; ouName: string };
export interface EligibleImport extends ImportEligibilityInput { destination: Destination }
export interface ImportPlacementDeps extends ImportEligibilityDeps {
  readReceipt(key: string): Promise<ImportReceipt | undefined>;
  persistReceipt(rootId: string, next: ImportReceipt, previous?: ImportReceipt): Promise<ImportReceipt>;
  createSharedOu(rootId: string, ouName: string): Promise<SharedPlacement>;
  moveAccount(accountId: string, source: string, destination: string): Promise<void>;
}

async function proveMembership(deps: ImportEligibilityDeps, expected: ImportEligibilityInput) {
  const { binding, declaration: { accountId } } = expected;
  const org = await deps.readOrganization();
  if (org?.Id !== binding.organizationId || org.MasterAccountId !== binding.managementAccountId || org.FeatureSet !== 'ALL') {
    throw new Error('imports require the bound all-features organization');
  }
  const account = await deps.readAccount(accountId);
  if (account?.Id !== accountId || account.State !== 'ACTIVE' || account.JoinedMethod !== 'INVITED') {
    throw new Error('the declared account must accept its invitation and be ACTIVE');
  }
}

async function proveLegacyOu(deps: ImportEligibilityDeps, rootId: string, r: LegacyImportReceipt): Promise<void> {
  const siblings = await deps.listChildOus(rootId);
  if (siblings.some((ou) => ou.Name === r.ouName && ou.Id !== r.ouId)) throw new Error('an unowned sibling OU already has that name; choose another ouName');
  if (r.ouId && (!siblings.some((ou) => ou.Id === r.ouId && ou.Name === r.ouName) ||
      (await deps.listOuAccounts(r.ouId)).some((id) => id !== r.accountId))) throw new Error('the owned OU is missing, changed, or not dedicated to this account');
}

function checkParent(parent: string, rootId: string, ouId: string | undefined, allowRoot: boolean): void {
  if (parent !== ouId && !(allowRoot && parent === rootId)) throw new Error('account parent is outside its permitted root or import OU');
}

function placementOf({ rootId, ouId, ouName, owner }: SharedPlacement): SharedPlacement { return { rootId, ouId, ouName, owner }; }

export function registeredSharedReceipt({ declaration: { key, accountId }, binding }: ImportEligibilityInput, placement: SharedPlacement) {
  return { version: 2, kind: 'imported', installationId: binding.installationId, key, accountId, ...placement, phase: 'registered' } as const;
}

async function resolveShared(deps: ImportEligibilityDeps, input: ImportEligibilityInput): Promise<Exclude<Destination, { kind: 'recorded' }>> {
  const { rootId, declaration: { ouName }, protectedOuIds, receipts } = input;
  const siblings = await deps.listChildOus(rootId);
  const ouId = resolveRootOu(rootId, ouName, siblings);
  if (['Infrastructure', 'Applications'].includes(ouName) || (ouId && (protectedOuIds.has(ouId) ||
      receipts.some((r) => r.version === 1 && r.ouId === ouId)))) throw new Error('cannot use a protected organizational unit for a shared import');
  const native = await deps.readSharedOu(rootId, ouName);
  let placement: SharedPlacement | undefined;
  if (native.state === 'applied') {
    placement = native.placement;
    assertLiveSharedOu(placement, siblings);
  } else if (ouId) {
    if (native.state === 'pending') throw new Error('a pending shared OU creation conflicts with an existing OU');
    placement = { rootId, ouId, ouName, owner: { kind: 'external' } };
  }
  for (const r of receipts) {
    if (r.version === 2 && (r.ouName === ouName || (ouId && r.ouId === ouId)) && !isDeepStrictEqual(placement, placementOf(r))) {
      throw new Error('the recorded shared import OU no longer matches live or native ownership');
    }
  }
  return placement ? { kind: 'reuse', placement } : { kind: 'create', ouName };
}

async function proveRecorded(deps: ImportEligibilityDeps, input: ImportEligibilityInput, r: ImportReceipt): Promise<string> {
  const parent = await deps.readParent(r.accountId);
  checkParent(parent, input.rootId, r.ouId, r.phase === 'registered');
  if (r.version === 1) await proveLegacyOu(deps, input.rootId, r);
  else {
    const current = await resolveShared(deps, input);
    if (current.kind !== 'reuse' || !isDeepStrictEqual(current.placement, placementOf(r))) throw new Error('shared import OU no longer matches its receipt');
  }
  return parent;
}

export async function qualifyImport(deps: ImportEligibilityDeps, input: ImportEligibilityInput): Promise<EligibleImport> {
  const { accountId, key, ouName } = input.declaration;
  importRootIdSchema.parse(input.rootId);
  if (accountId === input.binding.managementAccountId || accountId === input.binding.orgInfraAccountId || input.reservedIds.has(accountId)) {
    throw new Error('account ID is reserved by the core or retirement inventory');
  }
  const prior = input.receipts.filter((r) => r.key === key || r.accountId === accountId);
  if (prior.length > 1 || prior.some((r) => r.key !== key || r.accountId !== accountId || ouName !== r.ouName)) {
    throw new Error('cannot rename or remap an established import');
  }
  await proveMembership(deps, input);
  if (prior[0]) {
    await proveRecorded(deps, input, prior[0]);
    return { ...input, destination: { kind: 'recorded', receipt: prior[0] } };
  }
  const parent = await deps.readParent(accountId);
  const destination = await resolveShared(deps, input);
  checkParent(parent, input.rootId, destination.kind === 'reuse' ? destination.placement.ouId : undefined, true);
  return { ...input, destination };
}

export async function ensureImportPlacement(deps: ImportPlacementDeps, expected: EligibleImport): Promise<ImportReceipt> {
  const { rootId, destination, declaration: { key, accountId } } = expected;
  await proveMembership(deps, expected);
  let r = await deps.readReceipt(key);
  if (destination.kind === 'recorded') {
    if (!r) throw new Error('registered import receipt is missing');
    assertReceiptTransition(destination.receipt, r);
  } else {
    if (r) throw new Error('import receipt appeared concurrently; rerun');
    const current = await resolveShared(deps, expected);
    if (!isDeepStrictEqual(current, destination)) throw new Error('shared import OU changed during enrollment; rerun');
    const parent = await deps.readParent(accountId);
    checkParent(parent, rootId, current.kind === 'reuse' ? current.placement.ouId : undefined, true);
    const placement = current.kind === 'reuse' ? current.placement : await deps.createSharedOu(rootId, current.ouName);
    const registered = registeredSharedReceipt(expected, placement);
    await proveRecorded(deps, expected, registered);
    r = await deps.persistReceipt(rootId, registered);
    if (!isDeepStrictEqual(registered, r)) throw new Error('initial shared import receipt did not verify');
  }
  if (!r.ouId) throw new Error('missing native import OU ID');
  const parent = await proveRecorded(deps, expected, r);
  if (parent === rootId) {
    await deps.moveAccount(r.accountId, rootId, r.ouId);
    if (await proveRecorded(deps, expected, r) !== r.ouId) throw new Error('import move is not yet visible in Organizations');
  }
  return r.phase === 'registered' ? deps.persistReceipt(rootId, { ...r, phase: 'placed' }, r) : r;
}
