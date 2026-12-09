import { DescribeAccountCommand, DescribeOrganizationCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { createInventoryReader } from './cfn-adapter.js';
import { loadInventory, type InventoryReader } from './read-inventory.js';
import { installationIdentity, type InventorySnapshot } from './types.js';

export async function loadLiveInventory(input: {
  cfn: CloudFormationClient; orgs: OrganizationsClient; sts: STSClient;
  organizationName: string; homeRegion: string; mode: 'bootstrap' | 'steady';
  inventoryReader?: InventoryReader;
}): Promise<InventorySnapshot | null> {
  const caller = await input.sts.send(new GetCallerIdentityCommand({}));
  const organization = await input.orgs.send(new DescribeOrganizationCommand({}));
  const management = organization.Organization?.MasterAccountId;
  if (!management || !/^\d{12}$/.test(management) || caller.Account !== management) {
    throw new Error('native inventory discovery requires the live organization management account caller');
  }
  const expected = installationIdentity({ managementAccountId: management, organizationId: organization.Organization?.Id ?? '',
    organizationName: input.organizationName, homeRegion: input.homeRegion });
  const inventory = await loadInventory(input.inventoryReader ?? createInventoryReader(input.cfn), expected, input.mode);
  if (!inventory) return null;
  const accountStates: Record<string, string> = {};
  for (const account of Object.values(inventory.accounts)) {
    if (!account.accountId) continue;
    try {
      const result = await input.orgs.send(new DescribeAccountCommand({ AccountId: account.accountId }));
      accountStates[account.accountId] = result.Account?.State ?? result.Account?.Status ?? 'UNKNOWN';
    } catch (error) {
      // Closed accounts can eventually disappear from Organizations. Retain
      // their native identity, but never authorize activation/closure from it.
      if (error instanceof Error && error.name === 'AccountNotFoundException') accountStates[account.accountId] = 'NOT_IN_ORGANIZATION';
      else throw error;
    }
  }
  return { ...inventory, accountStates };
}
