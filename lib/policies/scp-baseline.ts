import { ListPoliciesCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';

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
