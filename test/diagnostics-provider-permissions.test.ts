import { expect, test } from 'vitest';
import { managementPermissionStatements } from '../lib/bootstrap/deployment-permissions.js';
import fixture from './fixtures/provider-permissions.json' with { type: 'json' };

test('management provider grants cover shared-set assignments to members without cross-account IAM authority', () => {
  const statements = managementPermissionStatements({ partition: 'aws', accountId: '111111111111', region: 'us-west-2' }).map((s) => s.toStatementJson());
  const list = (value: string | string[]) => Array.isArray(value) ? value : [value];
  const matches = (pattern: string, value: string) => new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(value);
  const allows = (action: string, resource: string, includeConditional = false) => statements.some((s) => s.Effect === 'Allow' && (includeConditional || !s.Condition) &&
    list(s.Action).some((a) => matches(a, action)) && list(s.Resource).some((r) => matches(r, resource)));
  const instance = 'arn:aws:sso:::instance/ssoins-1234567890123456';
  const set = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-2222222222222222';
  for (const actions of Object.values(fixture.permissionSet)) for (const action of actions) {
    expect(allows(action, instance), action).toBe(true); expect(allows(action, set), action).toBe(true);
  }
  for (const actions of Object.values(fixture.assignment)) for (const action of actions) {
    expect(allows(action, instance), action).toBe(true); expect(allows(action, 'arn:aws:sso:::account/111111111111'), action).toBe(true);
    expect(allows(action, 'arn:aws:sso:::account/666666666666'), action).toBe(true);
  }
  for (const action of fixture.managementProvisioning.roles) {
    expect(allows(action, 'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrgForgeDiagnostics_abc'), action).toBe(true);
  }
  for (const action of [...fixture.managementProvisioning.roles, 'iam:PassRole']) {
    // Include conditional grants too: PassRole's service condition must not hide
    // an accidentally widened member-account resource ARN from this check.
    expect(allows(action, 'arn:aws:iam::666666666666:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrgForgeDiagnostics_abc', true), action).toBe(false);
  }
  expect(allows('iam:PassRole', 'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrgForgeDiagnostics_abc', true)).toBe(true);
  expect(allows('cloudformation:ExecuteChangeSet', 'arn:aws:cloudformation:us-west-2:666666666666:stack/OrgForgeAccessAssignmentsStack/test')).toBe(false);
  expect(allows('sso:DeletePermissionSet', 'arn:aws:sso:::account/666666666666')).toBe(false);
});
