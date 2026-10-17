import { expect, test, vi } from 'vitest';
import { BASELINE_LEAVE_CLOSE_SCP, OUR_BASELINE_POLICY_NAME, decideScpStrategy, findAdoptedPolicyId } from '../lib/policies/scp-baseline.js';

test('baseline denies leave and self-close only', () => {
  const policy = JSON.parse(JSON.stringify(BASELINE_LEAVE_CLOSE_SCP)) as {
    Version: string;
    Statement: { Sid: string; Effect: string; Action: string[]; Resource: string }[];
  };
  expect(policy.Version).toBe('2012-10-17');
  expect(policy.Statement).toHaveLength(1);
  const [statement] = policy.Statement;
  expect(statement.Sid).toBe('DenyMemberLeaveOrSelfClose');
  expect(statement.Effect).toBe('Deny');
  expect([...statement.Action].sort()).toEqual(['account:CloseAccount', 'organizations:LeaveOrganization']);
  expect(statement.Resource).toBe('*');
});

test('adopts existing default controls', () => {
  expect(decideScpStrategy(['DefaultSecurityControls', 'FullAWSAccess'])).toBe('adopt');
  expect(decideScpStrategy(['DenyLeaveOrg'])).toBe('adopt');
  expect(decideScpStrategy(['FullAWSAccess'])).toBe('create');
  expect(decideScpStrategy([])).toBe('create');
});

test('our owned baseline name forces create even among external candidates', () => {
  expect(OUR_BASELINE_POLICY_NAME).toBe('OrgForgeBaselineLeaveClose');
  expect(decideScpStrategy(['FullAWSAccess', OUR_BASELINE_POLICY_NAME])).toBe('create');
  expect(decideScpStrategy([OUR_BASELINE_POLICY_NAME])).toBe('create');
  // ours present ⇒ our owned policy wins even when external defaults exist
  expect(decideScpStrategy(['DefaultSecurityControls', OUR_BASELINE_POLICY_NAME])).toBe('create');
});

test('adopted policy lookup never selects our owned name even though it mentions leave', () => {
  expect(findAdoptedPolicyId([{ Name: OUR_BASELINE_POLICY_NAME, Id: 'p-ours' }])).toBeUndefined();
  expect(findAdoptedPolicyId([{ Name: 'FullAWSAccess', Id: 'p-full' }])).toBeUndefined();
  expect(findAdoptedPolicyId([{ Name: 'DefaultSecurityControls', Id: 'p-def' }])).toBe('p-def');
});

test('finds adopted policy ID', () => {
  expect(findAdoptedPolicyId([{ Name: 'FullAWSAccess', Id: 'p-full' }])).toBeUndefined();
  expect(
    findAdoptedPolicyId([
      { Name: 'FullAWSAccess', Id: 'p-full' },
      { Name: 'DefaultSecurityControls', Id: 'p-def' },
    ]),
  ).toBe('p-def');
});

test('lists all policy pages', async () => {
  const { listOrganizationPolicies } = await import('../lib/policies/scp-baseline.js');
  const send = vi
    .fn()
    .mockResolvedValueOnce({ Policies: [{ Name: 'A', Id: '1' }], NextToken: 't' })
    .mockResolvedValueOnce({ Policies: [{ Name: 'B', Id: '2' }] });
  await expect(listOrganizationPolicies({ send } as never)).resolves.toEqual([
    { Name: 'A', Id: '1' },
    { Name: 'B', Id: '2' },
  ]);
  expect(send).toHaveBeenCalledTimes(2);
});
