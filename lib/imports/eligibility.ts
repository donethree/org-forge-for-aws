import type { ImportBinding, ImportedAccountDeclaration } from './contracts.js';
import { importOuNameSchema } from './contracts.js';
import { assertReceiptTransition, importRootIdSchema, type ImportReceipt } from './inventory.js';

export interface ImportEligibilityDeps {
  readOrganization(): Promise<{ Id?: string; MasterAccountId?: string; FeatureSet?: string } | undefined>;
  readAccount(id: string): Promise<{ Id?: string; Name?: string; State?: string; JoinedMethod?: string } | undefined>;
  readParent(id: string): Promise<string>;
  listChildOus(rootId: string): Promise<{ Id?: string; Name?: string }[]>;
  listOuAccounts(ouId: string): Promise<string[]>;
}
export interface ImportEligibilityInput {
  binding: ImportBinding;
  rootId: string;
  declaration: ImportedAccountDeclaration;
  reservedIds: ReadonlySet<string>;
  receipts: readonly ImportReceipt[];
}
export interface EligibleImport extends ImportEligibilityInput { receipt: ImportReceipt }
export interface ImportPlacementDeps extends ImportEligibilityDeps {
  readReceipt(key: string): Promise<ImportReceipt | undefined>;
  persistReceipt(rootId: string, next: ImportReceipt, previous?: ImportReceipt): Promise<ImportReceipt>;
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
  return account;
}

async function proveParent(deps: ImportEligibilityDeps, rootId: string, r: ImportReceipt): Promise<string> {
  const parent = await deps.readParent(r.accountId);
  if (parent !== r.ouId && (parent !== rootId || r.phase !== 'registered')) throw new Error('account is outside its expected root or dedicated OU');
  const siblings = await deps.listChildOus(rootId);
  if (siblings.some((ou) => ou.Name === r.ouName && ou.Id !== r.ouId)) throw new Error('an unowned sibling OU already has that name; choose another ouName');
  if (r.ouId && (!siblings.some((ou) => ou.Id === r.ouId && ou.Name === r.ouName) ||
      (await deps.listOuAccounts(r.ouId)).some((id) => id !== r.accountId))) throw new Error('the owned OU is missing, changed, or not dedicated to this account');
  return parent;
}

export async function qualifyImport(deps: ImportEligibilityDeps, input: ImportEligibilityInput): Promise<EligibleImport> {
  const { accountId, key, ouName } = input.declaration;
  importRootIdSchema.parse(input.rootId);
  if (accountId === input.binding.managementAccountId || accountId === input.binding.orgInfraAccountId || input.reservedIds.has(accountId)) {
    throw new Error('account ID is reserved by the core or retirement inventory');
  }
  const prior = input.receipts.filter((r) => r.key === key || r.accountId === accountId);
  if (prior.length > 1 || prior.some((r) => r.key !== key || r.accountId !== accountId || (ouName !== undefined && ouName !== r.ouName))) {
    throw new Error('cannot rename or remap an established import');
  }
  const account = await proveMembership(deps, input);
  const name = importOuNameSchema.parse(prior[0]?.ouName ?? ouName ?? account.Name);
  const receipt: ImportReceipt = prior[0] ?? { version: 1, kind: 'imported', installationId: input.binding.installationId, key, accountId, ouName: name, phase: 'registered' };
  await proveParent(deps, input.rootId, receipt);
  return { ...input, receipt };
}

export async function ensureImportPlacement(deps: ImportPlacementDeps, expected: EligibleImport): Promise<ImportReceipt> {
  const { rootId } = expected;
  await proveMembership(deps, expected);
  let r = await deps.readReceipt(expected.receipt.key);
  if (r) assertReceiptTransition(expected.receipt, r);
  else if (expected.receipt.ouId) throw new Error('registered import OU is missing');
  else {
    await proveParent(deps, rootId, expected.receipt);
    r = await deps.persistReceipt(rootId, expected.receipt);
  }
  if (!r.ouId) throw new Error('missing native import OU ID');
  const parent = await proveParent(deps, rootId, r);
  if (parent === rootId) {
    await deps.moveAccount(r.accountId, rootId, r.ouId);
    if (await proveParent(deps, rootId, r) !== r.ouId) throw new Error('import move is not yet visible in Organizations');
  }
  return r.phase === 'registered' ? deps.persistReceipt(rootId, { ...r, phase: 'placed' }, r) : r;
}
