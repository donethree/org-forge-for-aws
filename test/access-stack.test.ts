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

test('exactly one group source required', () => {
  expect(() => synth({})).toThrow(/exactly one/i);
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
