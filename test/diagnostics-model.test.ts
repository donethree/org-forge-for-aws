import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';

test('old configurations default diagnostics off without changing legacy identity declarations', () => {
  const config = validateOrganizationConfig(example);
  expect(config.identity.permissions).toEqual({ diagnostics: { enabled: false } });
  expect(config.identity.groups).toEqual(example.identity.groups);
  expect(config.identity.permissionSets).toEqual(example.identity.permissionSets);
});

test('default permission settings are independent for each parsed configuration', () => {
  const first = validateOrganizationConfig(example);
  first.identity.permissions.diagnostics.enabled = true;
  expect(validateOrganizationConfig(example).identity.permissions.diagnostics.enabled).toBe(false);
});

test('diagnostics is independently enabled without adding names to base declarations', () => {
  const config = validateOrganizationConfig({ ...example, identity: { ...example.identity, permissions: { diagnostics: { enabled: true } } } });
  expect(config.identity.permissions.diagnostics.enabled).toBe(true);
  expect(config.identity.groups).toEqual(['OrgAdmins', 'ReleaseApprovers']);
  expect(Object.keys(config.identity.permissionSets).sort()).toEqual(['OrganizationAdmin', 'PlatformOperator', 'ReleaseApprover']);
});

test.each([null, {}, { enabled: 'true' }, { enabled: true, sessionHours: 8 }, { enabled: true, policies: [] }])(
  'invalid diagnostics configuration is rejected: %j', (diagnostics) => {
    expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, permissions: { diagnostics } } })).toThrow();
  });

test('diagnostics cannot be enabled with identity disabled', () => {
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity,
    enabled: false, permissions: { diagnostics: { enabled: true } } } })).toThrow(/diagnostics.*identity/i);
});

test('permissions can be omitted or empty, but reject unknown permission flags and the old diagnostics path', () => {
  expect(validateOrganizationConfig({ ...example, identity: { ...example.identity, permissions: {} } })
    .identity.permissions.diagnostics.enabled).toBe(false);
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, permissions: null } })).toThrow();
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, permissions: { anything: true } } })).toThrow();
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, diagnostics: { enabled: true } } })).toThrow();
});

test('diagnostics names are reserved even when global identity is disabled', () => {
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false,
    groups: [...example.identity.groups, 'OrgForgeDiagnostics'] } })).toThrow(/reserved/i);
  expect(() => validateOrganizationConfig({ ...example, identity: { ...example.identity, enabled: false,
    permissionSets: { ...example.identity.permissionSets, OrgForgeDiagnostics: { sessionHours: 1, policies: [] } } } })).toThrow(/reserved/i);
});
