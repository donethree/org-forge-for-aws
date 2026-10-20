import { expect, test, vi } from 'vitest';
import { ensureAdoptedAttachment, resolveGroupIds, verifyAdoptedContent } from '../lib/access/deploy-access.js';
import { groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { BASELINE_LEAVE_CLOSE_SCP } from '../lib/policies/scp-baseline.js';

test('resolves group IDs from stack outputs', () => {
  expect(resolveGroupIds(['OrgAdmins', 'Developers'], { [groupOutputKey('OrgAdmins')]: 'g-1', [groupOutputKey('Developers')]: 'g-2', Other: 'x' })).toEqual({
    OrgAdmins: 'g-1',
    Developers: 'g-2',
  });
});

test('rejects adopted content that does not deny leave+close', () => {
  expect(() => verifyAdoptedContent(BASELINE_LEAVE_CLOSE_SCP)).not.toThrow();
  expect(() =>
    verifyAdoptedContent({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }),
  ).toThrow(/deny/i);
  expect(() =>
    verifyAdoptedContent({ Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: 'organizations:LeaveOrganization', Resource: '*' }] }),
  ).toThrow(/account:CloseAccount/i);
});

test('rejects narrow-resource, NotAction, and conditioned denies', () => {
  const narrow = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: ['organizations:LeaveOrganization', 'account:CloseAccount'], Resource: 'arn:aws:iam::111111111111:role/OnlyThis' }] };
  expect(() => verifyAdoptedContent(narrow)).toThrow(/Resource/i);
  const notAction = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', NotAction: 'iam:*', Resource: '*' }] };
  expect(() => verifyAdoptedContent(notAction)).toThrow(/NotAction|deny/i);
  const conditioned = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: ['organizations:LeaveOrganization', 'account:CloseAccount'], Resource: '*', Condition: { StringEquals: { 'aws:PrincipalTag/team': 'x' } } }] };
  expect(() => verifyAdoptedContent(conditioned)).toThrow(/Condition/i);
});

test('attaches adopted policy only when missing', async () => {
  const attached = { listTargets: vi.fn().mockResolvedValue(['r-x']), attachPolicy: vi.fn() };
  await expect(ensureAdoptedAttachment(attached, { policyId: 'p-1', rootId: 'r-x' })).resolves.toBe('already-attached');
  expect(attached.attachPolicy).not.toHaveBeenCalled();
  const missing = { listTargets: vi.fn().mockResolvedValue([]), attachPolicy: vi.fn().mockResolvedValue(undefined) };
  await expect(ensureAdoptedAttachment(missing, { policyId: 'p-1', rootId: 'r-x' })).resolves.toBe('attached');
  expect(missing.attachPolicy).toHaveBeenCalledWith('p-1', 'r-x');
});

test('lists policy targets across pages', async () => {
  const { listPolicyTargets } = await import('../lib/access/deploy-access.js');
  const send = vi
    .fn()
    .mockResolvedValueOnce({ Targets: [{ TargetId: 'r-a' }], NextToken: 't' })
    .mockResolvedValueOnce({ Targets: [{ TargetId: 'r-x' }] });
  await expect(listPolicyTargets({ send } as never, 'p-1')).resolves.toEqual(['r-a', 'r-x']);
  expect(send).toHaveBeenCalledTimes(2);
});
