import { expect, test } from 'vitest';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import example from './fixtures/config.js';
import { validateOrganizationConfig, type OrganizationConfig } from '../lib/config/schema.js';
import type { GeneratedConfig } from '../lib/config/generate.js';

const config = validateOrganizationConfig(example);

test('disabled identity has no member or management assignments', () => {
  const disabled = validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false } });
  expect(resolveAccessAssignments({ config: disabled, generated: generated() })).toEqual({ member: [], management: [] });
});

function generated(): GeneratedConfig {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-i', applications: 'ou-a' },
    accountIds: {
      orgInfra: '222222222222',
      source: '333333333333',
      dns: '444444444444',
      projects: { example: { beta: '666666666666', prod: '777777777777', 'dev-alice': '888888888888' } },
    },
    identityCenter: { instanceArn: 'arn:old', identityStoreId: 'd-old' },
  };
}

function configWithSandbox(): OrganizationConfig {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.sandbox = [
    { name: 'dev-alice', accountName: 'example-dev-alice', enabled: true, email: 'aws+dev-alice@example.com' },
  ];
  return validateOrganizationConfig(cfg);
}

test('maps default groups to env-scoped assignments', () => {
  const { member } = resolveAccessAssignments({ config: configWithSandbox(), generated: generated() });
  const dev = member.filter((a) => a.group === 'Developers');
  expect(dev).toContainEqual({ group: 'Developers', permissionSet: 'SandboxDeveloper', accountId: '888888888888', accountName: 'example-dev-alice' });
  expect(dev).toContainEqual({ group: 'Developers', permissionSet: 'EnvironmentReadOnly', accountId: '666666666666', accountName: 'example-beta' });
  expect(dev.some((a) => a.permissionSet === 'SandboxDeveloper' && a.accountId === '777777777777')).toBe(false);
  expect(member).toContainEqual({ group: 'Developers', permissionSet: 'CodeCommitDeveloper', accountId: '333333333333', accountName: 'source' });
  expect(member.filter((a) => a.permissionSet === 'ReleaseApprover').map((a) => a.accountId).sort()).toEqual(['222222222222', '333333333333']);
  expect(member).toContainEqual({ group: 'OrgAdmins', permissionSet: 'PlatformOperator', accountId: '222222222222', accountName: 'org-infra' });
});

test('release approvers receive distinct source application and org-infra organization approval assignments', () => {
  const { member } = resolveAccessAssignments({ config, generated: generated() });
  const approver = member.filter((a) => a.group === 'ReleaseApprovers');
  expect(approver).toEqual([
    { group: 'ReleaseApprovers', permissionSet: 'ReleaseApprover', accountId: '333333333333', accountName: 'source' },
    { group: 'ReleaseApprovers', permissionSet: 'ReleaseApprover', accountId: '222222222222', accountName: 'org-infra' },
  ]);
});

test('org admins hold OrganizationAdmin on every enabled project env account', () => {
  const { member } = resolveAccessAssignments({ config: configWithSandbox(), generated: generated() });
  const admin = member.filter((a) => a.group === 'OrgAdmins' && a.permissionSet === 'OrganizationAdmin');
  const ids = admin.map((a) => a.accountId).sort();
  expect(ids).toEqual(['222222222222', '333333333333', '444444444444', '666666666666', '777777777777', '888888888888']);
});

test('management list holds OrganizationAdmin only', () => {
  const { management } = resolveAccessAssignments({ config, generated: generated() });
  expect(management.length).toBeGreaterThan(0);
  for (const a of management) {
    expect(a.permissionSet).toBe('OrganizationAdmin');
    expect(a.accountId).toBe('111111111111');
  }
});

test('disabled envs produce no assignments', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.enabled = false;
  const { member } = resolveAccessAssignments({ config: validateOrganizationConfig(cfg), generated: generated() });
  expect(member.filter((a) => a.accountId === '666666666666')).toEqual([]);
});

test('unknown group in permission mapping fails', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.identity.groups = ['Strangers'];
  expect(() => resolveAccessAssignments({ config: validateOrganizationConfig(cfg), generated: generated() })).toThrow(/groups|Strangers/);
});
