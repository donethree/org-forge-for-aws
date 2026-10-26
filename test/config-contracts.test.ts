import { expect, test } from 'vitest';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';

const sandbox = (name: string) => ({ name, accountName: `sandbox-${name}`, email: `${name}@example.com`, enabled: true });
test.each([
  ['reserved sandbox beta', (c: any) => { c.projects[0].environments.sandbox = [sandbox('beta')]; }],
  ['reserved sandbox prod', (c: any) => { c.projects[0].environments.sandbox = [sandbox('prod')]; }],
  ['duplicate sandbox key', (c: any) => { c.projects[0].environments.sandbox = [sandbox('alice'), { ...sandbox('alice'), accountName: 'other', email: 'other@example.com' }]; }],
  ['case-only duplicate email', (c: any) => { c.projects[0].environments.beta.email = 'AWS+ORG-INFRA@EXAMPLE.COM'; }],
  ['trailing hyphen', (c: any) => { c.projects[0].key = 'project-'; }],
  ['repeated hyphen', (c: any) => { c.organizationName = 'my--org'; }],
  ['digit-led key', (c: any) => { c.projects[0].key = '123'; }],
  ['oversized key', (c: any) => { c.projects[0].key = 'a'.repeat(41); }],
  ['repository slash', (c: any) => { c.projects[0].repository = 'project/repo'; }],
  ['repository git suffix', (c: any) => { c.projects[0].repository = 'project.git'; }],
  ['reserved organization repository', (c: any) => { c.projects[0].repository = 'organization'; }],
  ['unknown home region', (c: any) => { c.homeRegion = 'us-fiction-1'; }],
  ['unknown deploy region', (c: any) => { c.projects[0].environments.beta.deployRegions = ['us-fiction-1']; }],
  ['duplicate deploy region', (c: any) => { c.projects[0].environments.beta.deployRegions = ['us-west-2', 'us-west-2']; }],
  ['wildcard domain', (c: any) => { c.dns.parentDomains = ['*.example.com']; }],
  ['empty domain label', (c: any) => { c.dns.parentDomains = ['example..com']; }],
  ['oversized domain label', (c: any) => { c.dns.parentDomains = ['a'.repeat(64) + '.com']; }],
  ['duplicate canonical domain', (c: any) => { c.dns.parentDomains = ['EXAMPLE.com.', 'example.com']; }],
  ['unknown group', (c: any) => { c.identity.groups.push('Unmapped'); }],
  ['missing group', (c: any) => { c.identity.groups = ['OrgAdmins']; }],
  ['unknown permission set', (c: any) => { c.identity.permissionSets.Other = { sessionHours: 1, policies: [] }; }],
  ['missing permission set', (c: any) => { delete c.identity.permissionSets.SandboxDeveloper; }],
  ['fractional session', (c: any) => { c.identity.permissionSets.OrganizationAdmin.sessionHours = 1.5; }],
  ['oversized session', (c: any) => { c.identity.permissionSets.OrganizationAdmin.sessionHours = 13; }],
  ['external IdP', (c: any) => { c.identity.externalIdp = {}; }],
  ['empty budgets', (c: any) => { c.billing.monthlyThresholdsUsd = []; }],
  ['infinite budget', (c: any) => { c.billing.monthlyThresholdsUsd = [Infinity]; }],
  ['sub-cent budget', (c: any) => { c.billing.monthlyThresholdsUsd = [1.001]; }],
  ['unsafe integer cents', (c: any) => { c.billing.monthlyThresholdsUsd = [Number.MAX_SAFE_INTEGER]; }],
  ['shares with disabled images', (c: any) => { c.foundation.images.enabled = false; c.foundation.images.amiShares = [{ name: 'base', amiIds: ['ami-0123'], projects: ['example'] }]; }],
  ['shares with no enabled recipients', (c: any) => { c.projects[0].environments.beta.enabled = false; c.projects[0].environments.prod.enabled = false; c.foundation.images.amiShares = [{ name: 'base', amiIds: ['ami-0123'], projects: ['example'] }]; }],
])('rejects unsupported config before deployment: %s', (_, corrupt) => {
  const config = structuredClone(example); corrupt(config);
  expect(() => validateOrganizationConfig(config)).toThrow();
});

test('unknown regions tell the operator to update the committed catalog', () => {
  expect(() => validateOrganizationConfig({ ...example, homeRegion: 'us-future-1' })).toThrow(/catalog.*update|update.*catalog/i);
});
test('decimal budgets and canonical domains are supported; disabled identity requires no unused mappings or resolution', () => {
  const config = validateOrganizationConfig({ ...example, dns: { parentDomains: ['EXAMPLE.COM.'] }, billing: { ...example.billing, monthlyThresholdsUsd: [0.01, 0.29, 1.25] },
    identity: { ...example.identity, enabled: false, groups: [], permissionSets: {} } });
  expect(config.dns.parentDomains).toEqual(['example.com']);
  expect(config.billing.monthlyThresholdsUsd).toEqual([0.01, 0.29, 1.25]);
  expect(resolveAccessAssignments({ config, get generated(): never { throw new Error('disabled identity must not resolve live IDs'); } })).toEqual({ member: [], management: [] });
});
test('invalid input reaches no account-changing dependency in the native orchestrator', async () => {
  const f = nativePhase2Fixture(); f.config.billing.monthlyThresholdsUsd = [Infinity];
  await expect(runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow();
  expect(f.writes).toEqual([]);
});

test.each([
  ['project control character', (c: any) => { c.projects[0].environments.beta.accountName = 'bad\naccount'; }],
  ['project non-ASCII name', (c: any) => { c.projects[0].environments.beta.accountName = 'café'; }],
  ['foundation control character', (c: any) => { c.foundation.orgInfra.accountName = 'bad\taccount'; }],
  ['project email over 64 characters', (c: any) => { c.projects[0].environments.beta.email = 'a'.repeat(60) + '@example.com'; }],
  ['project AWS-forbidden local-part punctuation', (c: any) => { c.projects[0].environments.beta.email = 'aws%project@example.com'; }],
  ['derived foundation email over 64 characters', (c: any) => { c.accountEmail.localPartPrefix = 'a'.repeat(45); }],
  ['derived foundation AWS-forbidden punctuation', (c: any) => { c.accountEmail.localPartPrefix = 'aws&billing'; }],
])('account service contracts reject %s before any inventory checkpoint', async (_, corrupt) => {
  const c = structuredClone(example); corrupt(c);
  expect(() => validateOrganizationConfig(c)).toThrow();
  const f = nativePhase2Fixture();
  await expect(runPhase2(f.deps, { config: c as never, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow();
  expect(f.writes).toEqual([]);
});

test('Organizations account email upper bound is inclusive and printable ASCII names remain supported', () => {
  const c = structuredClone(example);
  c.projects[0].environments.beta.accountName = 'Printable Account 123';
  c.projects[0].environments.beta.email = 'a'.repeat(52) + '@example.com';
  expect(c.projects[0].environments.beta.email).toHaveLength(64);
  expect(validateOrganizationConfig(c).projects[0].environments.beta!.email).toBe(c.projects[0].environments.beta.email);
});
