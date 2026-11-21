import { App, Stack, CfnOutput } from 'aws-cdk-lib';
import { CfnPermissionSet, CfnAssignment } from 'aws-cdk-lib/aws-sso';
import { CfnGroup } from 'aws-cdk-lib/aws-identitystore';
import { expect, test } from 'vitest';
import { OrgForgeAccessResourcesStack } from '../lib/access/access-stack.js';
import { OrgForgeAccessAssignmentsStack } from '../lib/access/assignment-stack.js';

const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const arn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
const app = () => new App({ autoSynth: false });
test('resource constructor owns groups and supplied permission sets, never assignments', () => {
  const stack = new OrgForgeAccessResourcesStack(app(), 'Resources', { instanceArn, identityStoreId: 'd-1234567890',
    groups: ['OrgAdmins', 'Developers'], permissionSets: { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } } });
  expect(stack.node.findAll().filter((n) => n instanceof CfnGroup)).toHaveLength(2);
  const sets = stack.node.findAll().filter((n): n is CfnPermissionSet => n instanceof CfnPermissionSet);
  expect(sets).toHaveLength(1); expect(sets[0].sessionDuration).toBe('PT4H');
  expect(stack.node.findAll().some((n) => n instanceof CfnAssignment)).toBe(false);
  expect(stack.node.findAll().filter((n) => n instanceof CfnOutput).every((n) => JSON.stringify(stack.resolve((n as CfnOutput).value)).includes('GroupId') || JSON.stringify(stack.resolve((n as CfnOutput).value)).includes('PermissionSetArn'))).toBe(true);
});
test.each(['group', 'set'])('unknown consumed %s refuses assignment construction', (missing) => {
  expect(() => new OrgForgeAccessAssignmentsStack(app(), 'Assignments', { instanceArn, groupIds: missing === 'group' ? {} : { OrgAdmins: 'g-1' },
    permissionSetArns: missing === 'set' ? {} : { PlatformOperator: arn }, assignments: [{ group: 'OrgAdmins', permissionSet: 'PlatformOperator', targetAccountId: '111111111111' }] })).toThrow(/OrgAdmins|PlatformOperator/);
});
test('assignment tuple identities survive reorder and deduplicate without generating templates', () => {
  const tuples = [{ group: 'team-a', permissionSet: 'PlatformOperator', targetAccountId: '222222222222' }, { group: 'team_a', permissionSet: 'PlatformOperator', targetAccountId: '333333333333' }];
  const inspect = (assignments: typeof tuples) => {
    const stack = new OrgForgeAccessAssignmentsStack(app(), 'Assignments', { instanceArn, groupIds: { 'team-a': 'g-1', team_a: 'g-2' }, permissionSetArns: { PlatformOperator: arn }, assignments });
    return Object.fromEntries(stack.node.findAll().filter((n): n is CfnAssignment => n instanceof CfnAssignment).map((n) => [Stack.of(n).getLogicalId(n), { permissionSetArn: n.permissionSetArn, principalId: n.principalId, targetId: n.targetId }]));
  };
  expect(Object.keys(inspect(tuples))).toHaveLength(2);
  expect(inspect([tuples[1], tuples[0], tuples[1]])).toEqual(inspect(tuples));
});
