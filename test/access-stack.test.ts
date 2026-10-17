import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeAccessStack } from '../lib/access/access-stack.js';

const sets = { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } };

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessStack(app, 'A', {
    instanceArn: 'arn:aws:sso:::instance/ssoins-x',
    identityStoreId: 'd-x',
    permissionSets: sets,
    scopeTag: 'delegated',
    ...props,
  } as never);
  return Template.fromStack(stack);
}

test('delegated mode creates groups, sets, assignments', () => {
  const t = synth({
    groups: ['OrgAdmins', 'Developers'],
    assignments: [{ group: 'Developers', permissionSet: 'PlatformOperator', targetAccountId: '222222222222' }],
  });
  const groups = t.findResources('AWS::IdentityStore::Group');
  expect(Object.keys(groups)).toHaveLength(2);
  expect(Object.keys(groups).sort()).toEqual(['GroupDevelopers', 'GroupOrgAdmins']);
  const setList = Object.values(t.findResources('AWS::SSO::PermissionSet')) as any[];
  expect(setList).toHaveLength(1);
  expect(setList[0].Properties.SessionDuration).toBe('PT4H');
  const assignments = Object.values(t.findResources('AWS::SSO::Assignment')) as any[];
  expect(assignments).toHaveLength(1);
  expect(assignments[0].Properties.TargetId).toBe('222222222222');
  expect(assignments[0].Properties.PrincipalType).toBe('GROUP');
  expect(JSON.stringify(assignments[0].Properties.PrincipalId)).toContain('GroupDevelopers');
});

test('management mode references external group IDs', () => {
  const t = synth({
    groupIds: { OrgAdmins: 'g-123' },
    assignments: [{ group: 'OrgAdmins', permissionSet: 'PlatformOperator', targetAccountId: '111111111111' }],
  });
  expect(Object.keys(t.findResources('AWS::IdentityStore::Group'))).toHaveLength(0);
  const assignments = Object.values(t.findResources('AWS::SSO::Assignment')) as any[];
  expect(assignments[0].Properties.PrincipalId).toBe('g-123');
});

test('management assignments reuse permission sets without duplicate resources', () => {
  const arn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
  const t = synth({ groupIds: { OrgAdmins: 'g-123' }, permissionSetArns: { PlatformOperator: arn }, assignments: [{ group: 'OrgAdmins', permissionSet: 'PlatformOperator', targetAccountId: '111111111111' }] });
  t.resourceCountIs('AWS::SSO::PermissionSet', 0);
  t.hasResourceProperties('AWS::SSO::Assignment', { PermissionSetArn: arn });
});

test('sets-only ownership mode creates permission sets and no group resources', () => {
  const t = synth({ assignments: [] });
  expect(Object.keys(t.findResources('AWS::IdentityStore::Group'))).toHaveLength(0);
  expect(Object.keys(t.findResources('AWS::SSO::Assignment'))).toHaveLength(0);
  t.resourceCountIs('AWS::SSO::PermissionSet', 1);
  t.hasOutput('PermissionSetPlatformOperatorArn', {});
  expect(JSON.stringify(t.toJSON()).length).toBeGreaterThan(0);
});

test('delegated stack consumes owned ARNs and creates only the missing sets', () => {
  const ownedArn = 'arn:aws:sso:::permissionSet/ssoins-x/ps-owned';
  const sets = {
    OrganizationAdmin: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/AdministratorAccess'] },
    PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] },
  };
  const t = synth({ permissionSets: sets, permissionSetArns: { OrganizationAdmin: ownedArn }, groups: ['OrgAdmins'], assignments: [] });
  const setList = Object.values(t.findResources('AWS::SSO::PermissionSet')) as any[];
  expect(setList).toHaveLength(1);
  expect((setList[0] as any).Properties.Name).toBe('PlatformOperator');
});

test('created assignments reference group id attributes, not group refs', () => {
  const t = synth({ groups: ['OrgAdmins'], assignments: [{ group: 'OrgAdmins', permissionSet: 'PlatformOperator', targetAccountId: '1' }] });
  const assignments = Object.values(t.findResources('AWS::SSO::Assignment')) as any[];
  expect(JSON.stringify(assignments[0].Properties.PrincipalId)).toEqual('{"Fn::GetAtt":["GroupOrgAdmins","GroupId"]}');
});

test('sets-only mode skips the one-group-source error', () => {
  expect(() => synth({ assignments: [] })).not.toThrow();
});

test('exactly one group source required', () => {
  expect(() => synth({})).toThrow(/exactly one|assignments/);
  expect(() => synth({ groups: ['A'], groupIds: { A: 'g-1' } })).toThrow(/exactly one/i);
});

test('delegated mode emits group ID outputs', () => {
  const t = synth({
    groups: ['OrgAdmins'],
    assignments: [],
  });
  t.hasOutput('GroupIdOrgAdmins', {});
});

test('unknown group or set in assignments fails', () => {
  expect(() =>
    synth({ groups: ['OrgAdmins'], assignments: [{ group: 'Nope', permissionSet: 'PlatformOperator', targetAccountId: '1' }] }),
  ).toThrow(/Nope/);
  expect(() =>
    synth({ groups: ['OrgAdmins'], assignments: [{ group: 'OrgAdmins', permissionSet: 'Nope', targetAccountId: '1' }] }),
  ).toThrow(/Nope/);
});
