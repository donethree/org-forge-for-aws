import { expect, test } from 'vitest';
import { synthesizeMemberTemplates, synthesizeManagementAssignments } from '../lib/pipeline/member-composition.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import { groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { nativeContext } from './fixtures/native-context.js';

test('native member composition uses the shared manifest, with account/region-specific baselines and no empty submissions', () => {
  const f = nativeContext(); const manifest = buildDeploymentManifest({ ...f, previous: [] });
  const templates = synthesizeMemberTemplates({ ...f, manifest });
  const baseline = templates['member/666666666666/us-west-2/MemberBaselineStack'];
  expect(JSON.stringify(baseline)).toContain('OrgForgeProjectBuildRolePaymentsBetaEuWest1');
  expect(templates['member/222222222222/us-west-2/OrgForgeProjectPipelinePayments119c1dcba898']).toBeTruthy();
  expect(Object.values(templates).every((t) => Object.keys(t.Resources).length > 0)).toBe(true);
  const accountOnly = nativeContext(false, false);
  const accountManifest = buildDeploymentManifest({ ...accountOnly, previous: [] });
  const accountTemplates = synthesizeMemberTemplates({ ...accountOnly, manifest: accountManifest });
  expect(Object.keys(accountTemplates).some((key) => key.endsWith('/AppReposStack') || key.endsWith('/OrgForgeProjectPipelinePayments'))).toBe(false);
  expect(JSON.stringify(accountTemplates['member/666666666666/us-west-2/MemberBaselineStack'])).toContain('Deny');
});

test('management assignments are synthesized only from live decoded group IDs and named owned set ARNs', () => {
  const f = nativeContext(true);
  const template = synthesizeManagementAssignments({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: '12345678-1234-1234-1234-123456789012' } })!;
  expect(Object.values(template.Resources).every((r) => r.Type === 'AWS::SSO::Assignment')).toBe(true);
  expect(JSON.stringify(template)).toContain('ps-1234567890123456');
  expect(() => synthesizeManagementAssignments({ ...f, groupOutputs: {} })).toThrow(/group/i);
  delete f.context.generated.identityCenter.permissionSetArns;
  expect(() => synthesizeManagementAssignments({ ...f, groupOutputs: { [groupOutputKey('OrgAdmins')]: 'g-native' } })).toThrow(/ARN|OrganizationAdmin/);
});
