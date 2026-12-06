import { App, CfnResource, Stack } from 'aws-cdk-lib';
import { CfnPermissionSet } from 'aws-cdk-lib/aws-sso';
import { CfnGroup } from 'aws-cdk-lib/aws-identitystore';
import { CfnAssignment } from 'aws-cdk-lib/aws-sso';
import { expect, test } from 'vitest';
import { composeDelegatedAccess } from '../lib/access/composition.js';
import { managementAssignmentProps } from '../lib/pipeline/member-composition.js';
import { groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { OrgForgeAccessAssignmentsStack } from '../lib/access/assignment-stack.js';
import { nativeContext } from './fixtures/native-context.js';
import { diagnosticsArn } from './fixtures/diagnostics.js';

function fixture(enabled: boolean, installed = true) {
  const f = nativeContext(true); f.config.identity.permissions.diagnostics = { enabled };
  if (installed) f.context.generated.identityCenter.permissionSetArns!.OrgForgeDiagnostics = diagnosticsArn;
  return { ...f, generated: f.context.generated, eligibleProjectKeys: new Set<string>() };
}

test('construction puts every management-provisioned set assignment in management, never a delegated copy', () => {
  const f = fixture(true); const app = new App({ autoSynth: false });
  const access = composeDelegatedAccess(app, f)!;
  const nodes = access.resources.node.findAll();
  expect(nodes.filter((n) => n instanceof CfnGroup).map((n) => (n as CfnGroup).displayName).sort())
    .toEqual(['Developers', 'OrgAdmins', 'OrgForgeDiagnostics', 'ReleaseApprovers']);
  const sets = nodes.filter((n) => n instanceof CfnPermissionSet) as CfnPermissionSet[];
  expect(sets.map((n) => n.name).sort()).toEqual(['CodeCommitDeveloper', 'EnvironmentReadOnly', 'PlatformOperator', 'ReleaseApprover', 'SandboxDeveloper']);
  const assignments = access.assignments.node.findAll().filter((n) => n instanceof CfnAssignment) as CfnAssignment[];
  const adminArn = f.generated.identityCenter.permissionSetArns!.OrganizationAdmin;
  expect(assignments.some((a) => [diagnosticsArn, adminArn].includes(a.permissionSetArn as string))).toBe(false);
  expect(assignments).not.toHaveLength(0); // delegated-only sets remain in org-infra
  const groupOutputs = { [groupOutputKey('OrgAdmins')]: 'admin-id', [groupOutputKey('OrgForgeDiagnostics')]: 'diag-id' };
  const management = new OrgForgeAccessAssignmentsStack(app, 'OrgForgeAccessAssignmentsStack', {
    ...managementAssignmentProps({ ...f, groupOutputs })!, env: { account: '111111111111', region: 'us-west-2' },
  });
  const shared = management.node.findAll().filter((n) => n instanceof CfnAssignment) as CfnAssignment[];
  for (const arn of [adminArn, diagnosticsArn]) {
    expect(shared.filter((a) => a.permissionSetArn === arn).map((a) => a.targetId).sort())
      .toEqual(['111111111111', '222222222222', '333333333333', '666666666666']);
  }
  expect(shared).toHaveLength(8);
});

test('disable retains installed group and removes diagnostic assignments; never-enabled config adds nothing', () => {
  for (const installed of [false, true]) {
    const access = composeDelegatedAccess(new App({ autoSynth: false }), fixture(false, installed))!;
    expect(access.resources.node.findAll().some((n) => n instanceof CfnGroup && n.displayName === 'OrgForgeDiagnostics')).toBe(installed);
    expect(access.assignments.node.findAll().some((n) => n instanceof CfnAssignment && n.permissionSetArn === diagnosticsArn)).toBe(false);
  }
  expect(() => composeDelegatedAccess(new App({ autoSynth: false }), fixture(true, false))).toThrow(/OrgForgeDiagnostics/);
});

test('management assignment props resolve the diagnostics group only when enabled and require owned output', () => {
  const f = fixture(true);
  const groupOutputs = { [groupOutputKey('OrgAdmins')]: 'admin-id', [groupOutputKey('OrgForgeDiagnostics')]: 'diag-id' };
  const props = managementAssignmentProps({ ...f, groupOutputs })!;
  expect(props.groupIds.OrgForgeDiagnostics).toBe('diag-id');
  expect(props.assignments).toContainEqual({ group: 'OrgForgeDiagnostics', permissionSet: 'OrgForgeDiagnostics', targetAccountId: '111111111111' });
  expect(props.permissionSetArns.OrgForgeDiagnostics).toBe(diagnosticsArn);
  expect(() => managementAssignmentProps({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: 'admin-id' } })).toThrow(/OrgForgeDiagnostics/);
  delete f.generated.identityCenter.permissionSetArns!.OrgForgeDiagnostics;
  expect(() => managementAssignmentProps({ ...f, groupOutputs })).toThrow(/OrgForgeDiagnostics/);
  f.config.identity.permissions.diagnostics.enabled = false;
  expect(managementAssignmentProps({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: 'admin-id' } })!.assignments).toHaveLength(4);
  f.config.identity.enabled = false;
  expect(managementAssignmentProps({ ...f, groupOutputs: {} })).toBeUndefined();
});

test('enabling diagnostics preserves every legacy construct logical ID and exposed resource property without synthesizing', () => {
  const inspect = (enabled: boolean) => {
    const f = fixture(enabled, enabled);
    const app = new App({ autoSynth: false });
    const access = composeDelegatedAccess(app, f)!;
    const management = new OrgForgeAccessAssignmentsStack(app, 'OrgForgeAccessAssignmentsStack', {
      ...managementAssignmentProps({ ...f, groupOutputs: {
        [groupOutputKey('OrgAdmins')]: 'admin-id', [groupOutputKey('OrgForgeDiagnostics')]: 'diag-id',
      } })!, env: { account: '111111111111', region: 'us-west-2' },
    });
    return Object.fromEntries([access.resources, access.assignments, management].flatMap((stack) => stack.node.findAll().filter((n) => n instanceof CfnResource)
      .map((node) => {
        const n = node as CfnResource;
        const fields = n instanceof CfnGroup ? { displayName: n.displayName, identityStoreId: n.identityStoreId }
          : n instanceof CfnPermissionSet ? { name: n.name, instanceArn: n.instanceArn, sessionDuration: n.sessionDuration, managedPolicies: n.managedPolicies, inlinePolicy: n.inlinePolicy }
            : n instanceof CfnAssignment ? { instanceArn: n.instanceArn, permissionSetArn: n.permissionSetArn, principalId: n.principalId, principalType: n.principalType, targetId: n.targetId, targetType: n.targetType } : {};
        return [`${stack.stackName}/${Stack.of(n).getLogicalId(n)}`, stack.resolve(fields)];
      })));
  };
  const before = inspect(false); const enabled = inspect(true);
  for (const [id, props] of Object.entries(before)) expect(enabled[id], id).toEqual(props);
  expect(Object.keys(enabled).length - Object.keys(before).length).toBe(5); // one group + four management-executed assignments
});
