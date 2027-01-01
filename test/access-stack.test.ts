import { App, Stack, CfnOutput } from 'aws-cdk-lib';
import { CfnPermissionSet, CfnAssignment } from 'aws-cdk-lib/aws-sso';
import { CfnGroup } from 'aws-cdk-lib/aws-identitystore';
import { expect, test } from 'vitest';
import { OrgForgeAccessResourcesStack } from '../lib/access/access-stack.js';
import { OrgForgeAccessAssignmentsStack } from '../lib/access/assignment-stack.js';
import { composeDelegatedAccess } from '../lib/access/composition.js';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import { nativeContext } from './fixtures/native-context.js';
import { policyDecision } from './fixtures/authorization.js';

const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const arn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
const app = () => new App({ autoSynth: false });
test('resource constructor owns groups and supplied permission sets, never assignments', () => {
  const stack = new OrgForgeAccessResourcesStack(app(), 'Resources', { instanceArn, identityStoreId: 'd-1234567890',
    groups: ['OrgAdmins', 'ReleaseApprovers'], permissionSets: { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } } });
  expect(stack.node.findAll().filter((n) => n instanceof CfnGroup)).toHaveLength(2);
  const sets = stack.node.findAll().filter((n): n is CfnPermissionSet => n instanceof CfnPermissionSet);
  expect(sets).toHaveLength(1); expect(sets[0].sessionDuration).toBe('PT4H');
  expect(stack.node.findAll().some((n) => n instanceof CfnAssignment)).toBe(false);
  expect(stack.node.findAll().filter((n) => n instanceof CfnOutput).every((n) => JSON.stringify(stack.resolve((n as CfnOutput).value)).includes('GroupId') || JSON.stringify(stack.resolve((n as CfnOutput).value)).includes('PermissionSetArn'))).toBe(true);
});

test('delegated composition renders only org approval capabilities and no legacy identity objects', () => {
  const { config, context: { generated } } = nativeContext(true);
  const { resources } = composeDelegatedAccess(app(), { config, generated })!;
  expect(resources.node.findAll().filter((n): n is CfnGroup => n instanceof CfnGroup).map((g) => g.displayName).sort())
    .toEqual(['OrgAdmins', 'ReleaseApprovers']);
  const sets = resources.node.findAll().filter((n): n is CfnPermissionSet => n instanceof CfnPermissionSet);
  expect(sets.map((s) => s.name).sort()).toEqual(['PlatformOperator', 'ReleaseApprover']);
  const pipeline = 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline';
  const actions = ['codepipeline:GetPipeline', 'codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution', 'codepipeline:ListPipelineExecutions', 'codepipeline:ListActionExecutions'];
  const policy = resources.resolve(sets.find((s) => s.name === 'ReleaseApprover')!.inlinePolicy);
  expect(policy).toEqual({ Version: '2012-10-17', Statement: [
    { Effect: 'Allow', Action: actions, Resource: pipeline },
    { Effect: 'Allow', Action: 'codepipeline:PutApprovalResult', Resource: `${pipeline}/*/*` },
    { Effect: 'Deny', Action: 'codepipeline:PutApprovalResult', NotResource: `${pipeline}/*/*` },
  ] });
  expect(policyDecision(policy.Statement, 'codepipeline:PutApprovalResult', `${pipeline}/Foundation/ApproveFoundation`)).toBe('allow');
  expect(policyDecision(policy.Statement, 'codepipeline:PutApprovalResult', 'arn:aws:codepipeline:us-west-2:333333333333:ForeignPipeline/Release/Approve')).toBe('deny');
  expect(resolveAccessAssignments({ config, generated }).member.filter((a) => a.group === 'ReleaseApprovers').map((a) => a.accountId)).toEqual(['222222222222']);
});

test('disabled identity does not read its projection; project reorder preserves assignment tuple identities', () => {
  const { config, context: { generated } } = nativeContext();
  expect(composeDelegatedAccess(app(), { config, generated: new Proxy(generated, { get() { throw new Error('identity projection must not be read'); } }) })).toBeUndefined();
  config.identity.enabled = true;
  config.projects.push({ key: 'analytics', templateVersion: '1.0', scps: [], environments: {
    beta: { enabled: true, accountName: 'analytics-beta', email: 'aws+analytics-beta@example.com' } } });
  generated.accountIds.projects!.analytics = { beta: '999999999999' };
  const assignments = () => {
    const stack = composeDelegatedAccess(app(), { config, generated })!.assignments;
    return Object.fromEntries(stack.node.findAll().filter((n): n is CfnAssignment => n instanceof CfnAssignment).map((n) => [Stack.of(n).getLogicalId(n), stack.resolve({ permissionSetArn: n.permissionSetArn, principalId: n.principalId, targetId: n.targetId })]));
  };
  const before = assignments(); config.projects.reverse();
  expect(assignments()).toEqual(before);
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
