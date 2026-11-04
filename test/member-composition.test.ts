import { expect, test } from 'vitest';
import { synthesizeMemberTemplates, synthesizeManagementAssignments } from '../lib/pipeline/member-composition.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import { groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { nativeContext } from './fixtures/native-context.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { trustAllows } from './fixtures/authorization.js';

test('native member composition uses the shared manifest, with account/region-specific baselines and no empty submissions', () => {
  const f = nativeContext(); const manifest = buildDeploymentManifest({ ...f, previous: [] });
  const templates = synthesizeMemberTemplates({ ...f, manifest });
  const baseline = templates['member/666666666666/us-west-2/MemberBaselineStack'];
  expect(JSON.stringify(baseline)).toContain('role/OrgForgeDeployBuildRole');
  expect(Object.keys(templates).some((key) => key.includes('ProjectPipeline'))).toBe(false);
  expect(Object.values(templates).every((t) => Object.keys(t.Resources).length > 0)).toBe(true);
  const accountOnly = nativeContext(false, false);
  const accountManifest = buildDeploymentManifest({ ...accountOnly, previous: [] });
  const accountTemplates = synthesizeMemberTemplates({ ...accountOnly, manifest: accountManifest });
  expect(Object.keys(accountTemplates).some((key) => key.endsWith('/AppReposStack') || key.endsWith('/OrgForgeProjectPipelinePayments'))).toBe(false);
  expect(JSON.stringify(accountTemplates['member/666666666666/us-west-2/MemberBaselineStack'])).toContain('role/OrgForgeDeployBuildRole');
});

test('beta and prod author bridges synthesize as retained member roles trusting their account admins', () => {
  const f = deliveryFixture();
  const manifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  const templates = synthesizeMemberTemplates({ config: f.config, context: f.context, manifest });
  const n = deliveryNames(f.contract.installationId, f.contract.projectKey);
  for (const envKey of ['beta', 'prod']) {
    const member = f.contract.members[envKey];
    const template = templates[`member/${member.accountId}/us-west-2/${n.stackPrefix}AuthorBridge`];
    expect(template).toBeTruthy();
    const role: any = Object.values(template!.Resources).find((r: any) => r.Type === 'AWS::IAM::Role');
    expect(role.Properties.RoleName).toBe(n.authorBridgeRoleName);
    expect(role.DeletionPolicy).toBe('Retain');
    expect(trustAllows(role.Properties.AssumeRolePolicyDocument, `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole`)).toBe(true);
    const policies = Object.values(template!.Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy');
    expect(JSON.stringify(policies)).toContain(`arn:aws:iam::${f.contract.source.accountId}:role/${n.authorRoleName}`);
  }
  expect(Object.keys(templates).filter((k) => k.includes('AuthorBridge')).length).toBe(2);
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
