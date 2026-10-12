import { expect, test, vi } from 'vitest';
import { ensureAdoptedAttachment, resolveGroupIds, verifyAdoptedContent } from '../lib/access/deploy-access.js';
import { BASELINE_LEAVE_CLOSE_SCP } from '../lib/policies/scp-baseline.js';

test('resolves group IDs from stack outputs', () => {
  expect(resolveGroupIds({ GroupIdOrgAdmins: 'g-1', GroupIdDevelopers: 'g-2', Other: 'x' })).toEqual({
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

test('attaches adopted policy only when missing', async () => {
  const attached = { listTargets: vi.fn().mockResolvedValue(['r-x']), attachPolicy: vi.fn() };
  await expect(ensureAdoptedAttachment(attached, { policyId: 'p-1', rootId: 'r-x' })).resolves.toBe('already-attached');
  expect(attached.attachPolicy).not.toHaveBeenCalled();
  const missing = { listTargets: vi.fn().mockResolvedValue([]), attachPolicy: vi.fn().mockResolvedValue(undefined) };
  await expect(ensureAdoptedAttachment(missing, { policyId: 'p-1', rootId: 'r-x' })).resolves.toBe('attached');
  expect(missing.attachPolicy).toHaveBeenCalledWith('p-1', 'r-x');
});
