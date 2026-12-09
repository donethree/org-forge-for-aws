import type { InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { memberEntryRoleName, type ImportBinding } from '../../lib/imports/contracts.js';
import { importOuStackName, importSharedOuStackName, importSharedReceiptStackName, parseImportReceipt, parseSharedImportOu,
  parseSharedImportReceipt, type ImportReceipt } from '../../lib/imports/inventory.js';
import { assertLiveSharedOu, type RootOu } from '../../lib/imports/shared-placement.js';
import type { HelperConfig } from './organization-model.js';

export interface ImportProfileReaders {
  readStack(name: string): Promise<OwnedStackSnapshot | null>;
  readAccount(id: string): Promise<{ Id?: string; State?: string; JoinedMethod?: string } | undefined>;
  readParent(id: string): Promise<string>;
  listChildOus(rootId: string): Promise<RootOu[]>;
}

export async function readReadyImport({ key, config, inventory, clients }: { key: string; config: HelperConfig;
  inventory: InventorySnapshot; clients: ImportProfileReaders }): Promise<ImportReceipt> {
  const declaration = config.importedAccounts?.find((a) => a.key === key);
  if (!declaration) throw new Error(`unknown or removed import ${key}`);
  const { accountId } = declaration;
  const orgInfraAccountId = inventory.accounts['foundation/org-infra']?.accountId;
  const rootId = inventory.stacks.OrgForgeBootstrapStack?.outputs.RootId;
  if (!rootId || !orgInfraAccountId) throw new Error('native root or org-infra account is missing');
  const binding: ImportBinding = { ...inventory.manifest.installation, orgInfraAccountId };
  if (accountId === binding.managementAccountId || Object.values(inventory.accounts).some((a) => a.accountId === accountId) ||
      inventory.manifest.retirements?.[accountId]) throw new Error('declared import overlaps core or historical account ownership');
  const [legacy, shared] = await Promise.all([clients.readStack(importOuStackName(key)), clients.readStack(importSharedReceiptStackName(key))]);
  if (legacy && shared) throw new Error('dual native import receipt records');
  if (!legacy && !shared) throw new Error('import is not ready; wait for the approved ImportAccounts action');
  const receipt = legacy ? parseImportReceipt(legacy, binding, rootId) : parseSharedImportReceipt(shared!, binding, rootId);
  if (receipt.phase !== 'ready' || receipt.key !== key || receipt.accountId !== accountId ||
      receipt.ouName !== declaration.ouName ||
      receipt.instance?.roleArn !== `arn:aws:iam::${accountId}:role/${memberEntryRoleName('imported')}`) {
    throw new Error('import declaration differs from verified native readiness');
  }
  const member = await clients.readAccount(accountId);
  if (member?.Id !== accountId || member.State !== 'ACTIVE' || member.JoinedMethod !== 'INVITED' ||
      await clients.readParent(accountId) !== receipt.ouId) throw new Error('import membership or OU placement has changed');
  if (receipt.version === 2) {
    assertLiveSharedOu(receipt, await clients.listChildOus(rootId));
    if (receipt.owner.kind === 'shared-stack') {
      const owned = await clients.readStack(importSharedOuStackName(binding.installationId, rootId, receipt.ouName));
      if (!owned || owned.stackId !== receipt.owner.stackId || parseSharedImportOu(owned, binding, rootId, receipt.ouName).ouId !== receipt.ouId) {
        throw new Error('shared import OU native ownership has changed');
      }
    }
  }
  return receipt;
}
