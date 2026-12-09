import { expect, test } from 'vitest';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import example from './fixtures/config.js';
import { validateOrganizationConfig, type OrganizationConfig } from '../lib/config/schema.js';
import type { GeneratedConfig } from '../lib/config/generate.js';
import { legacyDeveloperInlinePolicy } from '../lib/access/composition.js';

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

test('management executes OrganizationAdmin assignments for every enabled account, not only management', () => {
  const { member, management } = resolveAccessAssignments({ config: configWithSandbox(), generated: generated() });
  const admin = management.filter((a) => a.group === 'OrgAdmins' && a.permissionSet === 'OrganizationAdmin');
  const ids = admin.map((a) => a.accountId).sort();
  expect(ids).toEqual(['111111111111', '222222222222', '333333333333', '444444444444', '666666666666', '777777777777', '888888888888']);
  expect(member.some((a) => a.permissionSet === 'OrganizationAdmin')).toBe(false);
});

test('without diagnostics the management executor handles only OrganizationAdmin', () => {
  const { management } = resolveAccessAssignments({ config, generated: generated() });
  expect(management.length).toBeGreaterThan(0);
  for (const a of management) {
    expect(a.permissionSet).toBe('OrganizationAdmin');
  }
});

test('disabled envs produce no assignments', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.enabled = false;
  const { member, management } = resolveAccessAssignments({ config: validateOrganizationConfig(cfg), generated: generated() });
  expect([...member, ...management].filter((a) => a.accountId === '666666666666')).toEqual([]);
});

test('adding a new native project does not extend legacy developer account or Git access', () => {
  const installed = configWithSandbox();
  installed.projects[0] = { ...installed.projects[0], key: 'scratch', templateVersion: '0.1', repository: 'scratch' };
  installed.identity.permissions.diagnostics = { enabled: true };
  const live = generated();
  live.accountIds.projects!.scratch = live.accountIds.projects!.example;
  delete live.accountIds.projects!.example;
  const legacy = resolveAccessAssignments({ config: installed, generated: live }).member.filter((a) => a.group === 'Developers');
  const oldPolicy = legacyDeveloperInlinePolicy({ config: installed, generated: live });

  const expanded = validateOrganizationConfig({ ...installed, projects: [...installed.projects, { key: 'payments', templateVersion: '1.0', repository: 'payments', scps: [],
    environments: { beta: { enabled: true, accountName: 'payments-beta', email: 'payments-beta@example.com' } } }] });
  live.accountIds.projects!.payments = { beta: '999999999999' };
  const input = { config: expanded, generated: live, eligibleProjectKeys: new Set(['payments']) };
  const result = resolveAccessAssignments(input);
  expect(result.member.filter((a) => a.group === 'Developers')).toEqual(legacy);
  expect(oldPolicy.Statement.flatMap((s: { Resource?: string[] | string }) => s.Resource ?? [])).toContain('arn:aws:codecommit:us-west-2:333333333333:scratch');
  expect(legacyDeveloperInlinePolicy(input)).toEqual(oldPolicy);
  expect(result.management.filter((a) => a.accountId === '999999999999').map((a) => a.group).sort()).toEqual(['OrgAdmins', 'OrgForgeDiagnostics']);
});

test('an installation without legacy identity config has no Developers assignments, including in source', () => {
  const base = structuredClone(config);
  base.identity.groups = ['OrgAdmins', 'ReleaseApprovers'];
  for (const set of ['CodeCommitDeveloper', 'SandboxDeveloper', 'EnvironmentReadOnly']) delete base.identity.permissionSets[set];
  const result = resolveAccessAssignments({ config: base, generated: generated(), eligibleProjectKeys: new Set(['example']) });
  expect(result.member.filter((a) => a.group === 'Developers')).toEqual([]);
  expect(result.management.some((a) => a.accountId === '666666666666' && a.group === 'OrgAdmins')).toBe(true);
});

test('unknown group in permission mapping fails', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.identity.groups = ['Strangers'];
  expect(() => resolveAccessAssignments({ config: validateOrganizationConfig(cfg), generated: generated() })).toThrow(/groups|Strangers/);
});

test('diagnostics independently covers management, foundation and every enabled project account once', () => {
  const config = configWithSandbox();
  config.identity.permissions.diagnostics = { enabled: true };
  config.projects[0].environments.sandbox!.push({ name: 'dev-bob', accountName: 'example-dev-bob', enabled: true, email: 'bob@example.com' });
  const live = generated();
  live.accountIds.projects!.example['dev-bob'] = '999999999999';
  const result = resolveAccessAssignments({ config, generated: live });
  const diagnostics = [...result.member, ...result.management].filter((a) => a.group === 'OrgForgeDiagnostics');
  expect(diagnostics.map((a) => a.accountId).sort()).toEqual(['111111111111', '222222222222', '333333333333',
    '444444444444', '666666666666', '777777777777', '888888888888', '999999999999']);
  expect(diagnostics.every((a) => a.permissionSet === 'OrgForgeDiagnostics')).toBe(true);
  expect(result.member.some((a) => ['OrganizationAdmin', 'OrgForgeDiagnostics'].includes(a.permissionSet))).toBe(false);
  expect(result.management.filter((a) => a.group === 'OrgForgeDiagnostics')).toEqual(diagnostics);
  config.identity.permissions.diagnostics = { enabled: false };
  const legacy = resolveAccessAssignments({ config, generated: live });
  expect(result.member.filter((a) => a.group !== 'OrgForgeDiagnostics')).toEqual(legacy.member);
  expect(result.management.filter((a) => a.group !== 'OrgForgeDiagnostics')).toEqual(legacy.management);
});

test('diagnostics excludes disabled, pending and nonactive native projection accounts, deduplicating IDs', () => {
  const config = configWithSandbox(); config.identity.permissions.diagnostics = { enabled: true };
  config.foundation.dns.enabled = false;
  config.projects[0].environments.beta!.enabled = false;
  const live = generated();
  delete live.accountIds.projects!.example.prod; // inactive/archived accounts are absent from native active projection
  live.accountIds.projects!.example['dev-alice'] = '';
  live.accountIds.source = live.accountIds.orgInfra;
  const result = resolveAccessAssignments({ config, generated: live });
  expect(result.member.some((a) => a.group === 'OrgForgeDiagnostics')).toBe(false);
  expect(result.management.filter((a) => a.group === 'OrgForgeDiagnostics').map((a) => a.accountId)).toEqual(['111111111111', '222222222222']);
});
