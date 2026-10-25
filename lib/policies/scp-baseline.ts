import { ListPoliciesCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import type { InventorySnapshot } from '../inventory/types.js';

export function resolveScpBaseline(policies: { Name?: string; Id?: string }[], inventory: InventorySnapshot): { strategy: 'adopt' | 'create'; policyId?: string } {
  const own = policies.filter((p) => p.Name === OUR_BASELINE_POLICY_NAME);
  const stack = inventory.stacks.OrgForgePoliciesStack;
  const resources = Object.entries(stack?.template.Resources ?? {}).filter(([, r]) => r.Type === 'AWS::Organizations::Policy' && r.Properties?.Name === OUR_BASELINE_POLICY_NAME);
  if (own.length || resources.length) {
    const installation = inventory.manifest.installation;
    const arn = stack?.stackId.split(':');
    if (own.length !== 1 || !own[0].Id || resources.length !== 1 || !stack || !inventory.manifest.stacks.OrgForgePoliciesStack ||
        stack.stackName !== 'OrgForgePoliciesStack' || arn?.[3] !== installation.homeRegion || arn?.[4] !== installation.managementAccountId ||
        stack.tags['org-forge:installation'] !== installation.installationId || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(stack.status) ||
        stack.physicalIds[resources[0][0]] !== own[0].Id) throw new Error('ambiguous or missing SCP native ownership: inspect the same-name baseline policy before any mutation');
    return { strategy: 'create' };
  }
  const strategy = decideScpStrategy(policies.map((p) => p.Name ?? ''));
  const policyId = findAdoptedPolicyId(policies);
  if (strategy === 'adopt' && !policyId) throw new Error('external baseline is missing its policy ID');
  return { strategy, ...(strategy === 'adopt' ? { policyId } : {}) };
}

/** Baseline root SCP: member accounts cannot leave the org or close themselves. */
export const BASELINE_LEAVE_CLOSE_SCP = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'DenyMemberLeaveOrSelfClose',
      Effect: 'Deny',
      Action: ['organizations:LeaveOrganization', 'account:CloseAccount'],
      Resource: '*',
    },
  ],
} as const;

/**
 * Our owned baseline policy name. `create` mode names it deterministically so
 * re-runs see an owned policy and keep managing it instead of adopting an
 * external platform default.
 */
export const OUR_BASELINE_POLICY_NAME = 'OrgForgeBaselineLeaveClose';

const EXTERNAL_BASELINE_NAME = /leave|close|departure|baseline|default/i;

/** External candidates are never ours; ours always forces `create`. */
export function decideScpStrategy(existingPolicyNames: string[]): 'adopt' | 'create' {
  if (existingPolicyNames.includes(OUR_BASELINE_POLICY_NAME)) return 'create';
  return existingPolicyNames.some((name) => name !== OUR_BASELINE_POLICY_NAME && EXTERNAL_BASELINE_NAME.test(name)) ? 'adopt' : 'create';
}

/** ID of the existing policy to adopt (external names only — ours is owned). */
export function findAdoptedPolicyId(policies: { Name?: string; Id?: string }[]): string | undefined {
  return policies.find((p) => p.Name && p.Name !== OUR_BASELINE_POLICY_NAME && EXTERNAL_BASELINE_NAME.test(p.Name))?.Id;
}

/** List every SERVICE_CONTROL_POLICY across pages (default page is 20). */
export async function listOrganizationPolicies(client: Pick<OrganizationsClient, 'send'>): Promise<{ Name?: string; Id?: string }[]> {
  const policies: { Name?: string; Id?: string }[] = [];
  let nextToken: string | undefined;
  do {
    const out = (await client.send(new ListPoliciesCommand({ Filter: 'SERVICE_CONTROL_POLICY', NextToken: nextToken }))) as {
      Policies?: { Name?: string; Id?: string }[];
      NextToken?: string;
    };
    policies.push(...(out.Policies ?? []));
    nextToken = out.NextToken;
  } while (nextToken);
  return policies;
}
