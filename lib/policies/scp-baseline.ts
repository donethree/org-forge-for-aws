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
