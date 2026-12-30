import { expect, test } from 'vitest';
import starter from '../config/organization.config.example.js';
import { OrganizationConfig, validateOrganizationConfig } from '../lib/config/schema.js';

function fixture(portal: unknown, identityEnabled = true) {
  const config: Record<string, unknown> = {
    ...starter,
    identity: { ...starter.identity, enabled: identityEnabled },
  };
  if (portal === undefined) delete config.portal;
  else config.portal = portal;
  return config;
}

function parseFixture(portal: unknown, identityEnabled = true) {
  return validateOrganizationConfig(fixture(portal, identityEnabled));
}

function expectPortalIssue(portal: unknown, path: (string | number)[], identityEnabled = true) {
  const result = OrganizationConfig.safeParse(fixture(portal, identityEnabled));
  expect(result.error?.issues.map((issue) => issue.path)).toContainEqual(['portal', ...path]);
}

test('defaults a missing portal setting to disabled', () => {
  expect(parseFixture(undefined).portal).toStrictEqual({ enabled: false });
});

test('keeps an explicitly disabled portal off without Identity Center', () => {
  expect(parseFixture({ enabled: false }, false).portal).toStrictEqual({ enabled: false });
});

test('preserves the enabled portal hostname and explicit country order', () => {
  expect(parseFixture({ enabled: true, allowedCountries: ['US', 'DE'], hostname: 'forge.example.com' }).portal)
    .toStrictEqual({ enabled: true, allowedCountries: ['US', 'DE'], hostname: 'forge.example.com' });
});

test('accepts documented WAF country codes even without a custom hostname', () => {
  expect(parseFixture({ enabled: true, allowedCountries: ['XK', 'AX', 'GB'] }).portal)
    .toStrictEqual({ enabled: true, allowedCountries: ['XK', 'AX', 'GB'] });
});

test('requires an explicit country list when enabled', () => {
  expectPortalIssue({ enabled: true }, ['allowedCountries']);
});

test.each(['EU', 'XX', 'us', 'us-east-1', 'UK', '*', ' US'])('rejects %j as an allowed country', (country) => {
  expectPortalIssue({ enabled: true, allowedCountries: [country] }, ['allowedCountries', 0]);
});

test.each([
  { reason: 'empty', allowedCountries: [] },
  { reason: 'duplicated', allowedCountries: ['US', 'US'] },
])('rejects an allowed country list that is $reason', ({ allowedCountries }) => {
  expectPortalIssue({ enabled: true, allowedCountries }, ['allowedCountries']);
});

test.each([
  'https://forge.example.com', 'forge.example.com:443', '*.example.com', 'forge.example.com/ui',
  '192.0.2.1', '127.1', '0x7f.1', '::1', '[::1]', 'forge',
  '-forge.example.com', 'forge_.example.com', 'forge..example.com', 'forge.example.com\n',
  `${'a'.repeat(64)}.example.com`, `${`${'a'.repeat(63)}.`.repeat(4)}com`,
])('rejects %j as the portal hostname', (hostname) => {
  expectPortalIssue({ enabled: true, allowedCountries: ['US'], hostname }, ['hostname']);
});

test.each([
  { hostname: 'forge.example.com' }, { allowedCountries: ['US'] }, { suspended: true },
])('rejects %j on a disabled portal', (extra) => {
  expectPortalIssue({ enabled: false, ...extra }, []);
});

test.each([
  { hostedZoneId: 'Z123EXAMPLE' }, { certificateArn: 'not-an-input' }, { costEnabled: false },
])('rejects %j on an enabled portal', (extra) => {
  expectPortalIssue({ enabled: true, allowedCountries: ['US'], ...extra }, []);
});

test('rejects active portal intent when Identity Center is disabled', () => {
  expectPortalIssue({ enabled: true, allowedCountries: ['US'] }, ['enabled'], false);
});

test('allows an explicit suspension without Identity Center', () => {
  expect(parseFixture({ enabled: true, allowedCountries: ['US'], suspended: true }, false).portal)
    .toStrictEqual({ enabled: true, allowedCountries: ['US'], suspended: true });
});

test('still requires a country list for a suspended portal', () => {
  expectPortalIssue({ enabled: true, suspended: true }, ['allowedCountries'], false);
});

test('rejects a suspension flag other than explicit true', () => {
  expectPortalIssue({ enabled: true, allowedCountries: ['US'], suspended: false }, ['suspended']);
});

test.each([null, {}, { enabled: 'false' }])('rejects a malformed portal setting %j', (portal) => {
  expectPortalIssue(portal, portal === null ? [] : ['enabled']);
});
