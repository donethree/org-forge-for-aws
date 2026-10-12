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
 * Adopt the platform-managed default control when one already exists
 * (post-July-2026 console orgs); otherwise create our own baseline policy.
 */
export function decideScpStrategy(existingPolicyNames: string[]): 'adopt' | 'create' {
  return existingPolicyNames.some((name) => /leave|close|departure|baseline|default/i.test(name)) ? 'adopt' : 'create';
}

/** ID of the existing policy to adopt, if any. */
export function findAdoptedPolicyId(policies: { Name?: string; Id?: string }[]): string | undefined {
  return policies.find((p) => p.Name && /leave|close|departure|baseline|default/i.test(p.Name))?.Id;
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
