import { expect, test } from 'vitest';
import { BASELINE_LEAVE_CLOSE_SCP, decideScpStrategy, findAdoptedPolicyId } from '../lib/policies/scp-baseline.js';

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

test('finds adopted policy ID', () => {
  expect(findAdoptedPolicyId([{ Name: 'FullAWSAccess', Id: 'p-full' }])).toBeUndefined();
  expect(
    findAdoptedPolicyId([
      { Name: 'FullAWSAccess', Id: 'p-full' },
      { Name: 'DefaultSecurityControls', Id: 'p-def' },
    ]),
  ).toBe('p-def');
});
