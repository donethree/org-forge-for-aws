import { expect, test } from 'vitest';
import starter from '../config/organization.config.example.js';
import { OrganizationConfig, validateOrganizationConfig } from '../lib/config/schema.js';
import example from './fixtures/config.js';

test('rejects a legacy organization config without an audit key', () => {
  const config: Record<string, unknown> = { ...example };
  delete config.audit;
  expect(OrganizationConfig.safeParse(config).success).toBe(false);
});

test.each([
  ['audit is missing', undefined],
  ['cloudTrail is missing', {}],
])('requires explicit CloudTrail configuration when %s', (_, audit) => {
  expect(OrganizationConfig.safeParse({ ...example, audit }).success).toBe(false);
});

test.each([
  ['audit is missing', undefined, /add audit\.cloudTrail.*organization\.config\.ts/i],
  ['cloudTrail is missing', {}, /add audit\.cloudTrail.*organization\.config\.ts/i],
  ['enabled is missing', { cloudTrail: { retentionDays: 180 } }, /set audit\.cloudTrail\.enabled.*true or false/i],
  ['retentionDays is missing when enabled', { cloudTrail: { enabled: true } }, /set audit\.cloudTrail\.retentionDays.*positive integer/i],
])('gives a migration hint when %s', (_, audit, hint) => {
  expect(() => validateOrganizationConfig({ ...example, audit })).toThrow(hint);
});

test('the starter enables CloudTrail with 180-day retention', () => {
  expect(OrganizationConfig.parse(starter).audit?.cloudTrail).toStrictEqual({ enabled: true, retentionDays: 180 });
});

test.each([
  { enabled: false },
  { enabled: false, retentionDays: 180 },
])('preserves explicit CloudTrail opt-out %j', (cloudTrail) => {
  expect(OrganizationConfig.parse({ ...example, audit: { cloudTrail } }).audit?.cloudTrail).toStrictEqual(cloudTrail);
});

test.each([
  ['omitted enabled', { retentionDays: 180 }],
  ['non-boolean enabled', { enabled: 'false' }],
  ['enabled without retention', { enabled: true }],
  ['enabled with zero retention', { enabled: true, retentionDays: 0 }],
  ['enabled with fractional retention', { enabled: true, retentionDays: 1.5 }],
  ['disabled with zero retention', { enabled: false, retentionDays: 0 }],
  ['disabled with fractional retention', { enabled: false, retentionDays: 1.5 }],
  ['enabled with data events', { enabled: true, retentionDays: 180, dataEvents: true }],
  ['disabled with data events', { enabled: false, dataEvents: true }],
])('rejects CloudTrail config with %s', (_, cloudTrail) => {
  expect(OrganizationConfig.safeParse({ ...example, audit: { cloudTrail } }).success).toBe(false);
});

test('rejects unsupported settings at the audit level', () => {
  const audit = { cloudTrail: { enabled: false }, otherTrail: true };
  expect(OrganizationConfig.safeParse({ ...example, audit }).success).toBe(false);
});
