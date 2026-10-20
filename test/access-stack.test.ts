import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeAccessResourcesStack } from '../lib/access/access-stack.js';
import { OrgForgeAccessAssignmentsStack } from '../lib/access/assignment-stack.js';

const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const arn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
const sets = { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } };
const app = () => new App({ context: { '@aws-cdk/core:versionReporting': false } });

test('resource stage owns groups and supplied sets, never assignments', () => {
  const stack = new OrgForgeAccessResourcesStack(app(), 'Resources', { instanceArn, identityStoreId: 'd-1234567890',
    permissionSets: sets, groups: ['OrgAdmins', 'Developers'] });
  const t = Template.fromStack(stack);
  t.resourceCountIs('AWS::IdentityStore::Group', 2);
  t.resourceCountIs('AWS::SSO::PermissionSet', 1);
  t.resourceCountIs('AWS::SSO::Assignment', 0);
  t.hasResourceProperties('AWS::SSO::PermissionSet', { SessionDuration: 'PT4H' });
});

test('assignment-only stage consumes supplied ARNs and GroupId attributes, not composite Ref values', () => {
  const scope = app();
  const resources = new OrgForgeAccessResourcesStack(scope, 'Resources', { instanceArn, identityStoreId: 'd-1234567890',
    permissionSets: {}, groups: ['Developers'] });
  const stack = new OrgForgeAccessAssignmentsStack(scope, 'Assignments', { instanceArn,
    groupIds: resources.groupIds, permissionSetArns: { PlatformOperator: arn },
    assignments: [{ group: 'Developers', permissionSet: 'PlatformOperator', targetAccountId: '222222222222' }] });
  const t = Template.fromStack(stack);
  t.resourceCountIs('AWS::SSO::PermissionSet', 0);
  t.resourceCountIs('AWS::IdentityStore::Group', 0);
  t.hasResourceProperties('AWS::SSO::Assignment', { PermissionSetArn: arn, PrincipalType: 'GROUP' });
  const resourceTemplate = Template.fromStack(resources).toJSON();
  expect(JSON.stringify(resourceTemplate.Outputs)).toContain('GroupId');
  expect(Object.values(resourceTemplate.Outputs).every((o: any) => o.Value['Fn::GetAtt']?.[1] === 'GroupId')).toBe(true);
});

test.each(['group', 'set'])('unknown or missing consumed %s refuses instead of creating a resource', (missing) => {
  expect(() => new OrgForgeAccessAssignmentsStack(app(), 'Assignments', { instanceArn,
    groupIds: missing === 'group' ? {} : { OrgAdmins: 'g-1' }, permissionSetArns: missing === 'set' ? {} : { PlatformOperator: arn },
    assignments: [{ group: 'OrgAdmins', permissionSet: 'PlatformOperator', targetAccountId: '111111111111' }] })).toThrow(/OrgAdmins|PlatformOperator/);
});

test('assignment tuple IDs survive reorder, deduplicate and distinguish normalized group names', () => {
  const tuples = [
    { group: 'team-a', permissionSet: 'PlatformOperator', targetAccountId: '222222222222' },
    { group: 'team_a', permissionSet: 'PlatformOperator', targetAccountId: '333333333333' },
  ];
  function synth(assignments: typeof tuples) {
    return Template.fromStack(new OrgForgeAccessAssignmentsStack(app(), 'Assignments', { instanceArn,
      groupIds: { 'team-a': 'g-1', team_a: 'g-2' }, permissionSetArns: { PlatformOperator: arn }, assignments })).findResources('AWS::SSO::Assignment');
  }
  const first = synth(tuples);
  expect(Object.keys(first)).toHaveLength(2);
  expect(synth([tuples[1], tuples[0], tuples[1]])).toEqual(first);
});
