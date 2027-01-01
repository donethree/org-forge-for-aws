import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { parseHelperConfig } from '../bin/support/organization-model.js';
import starter from '../config/organization.config.example.js';

test('the local helper checks removed project fields even with valid explicit environments', () => {
  const project = { key: 'payments', templateVersion: '1.0', scps: [], environments: {
    beta: { enabled: true, accountName: 'payments-beta', email: 'beta@example.com' },
  } };
  expect(parseHelperConfig({ ...starter, projects: [project] }).projects).toHaveLength(1);
  expect(() => parseHelperConfig({ ...starter, projects: [{ ...project, repository: false }] })).toThrow(/repository/);
});

test.each([2, 41])('helpers accept valid deployed organization names of %s characters', (length) => {
  const organizationName = 'o'.repeat(length);
  expect(parseHelperConfig({ ...example, organizationName }).organizationName).toBe(organizationName);
});
test.each([1, 42])('helpers reject organization names outside the deployed contract: %s characters', (length) => {
  expect(() => parseHelperConfig({ ...example, organizationName: 'o'.repeat(length) })).toThrow();
});

test('organization helpers require existing configs to migrate explicitly', () => {
  const { audit: _, ...legacy } = example;
  expect(() => parseHelperConfig(legacy)).toThrow(/add audit\.cloudTrail.*organization\.config\.ts/i);
});

test.each([
  ['missing CloudTrail', {}],
  ['enabled without retention', { cloudTrail: { enabled: true } }],
  ['non-boolean enabled', { cloudTrail: { enabled: 'false' } }],
  ['invalid opt-out retention', { cloudTrail: { enabled: false, retentionDays: 1.5 } }],
  ['unknown flags', { cloudTrail: { enabled: true, retentionDays: 180, dataEvents: true } }],
])('organization helpers reject malformed audit config: %s', (_, audit) => {
  expect(() => parseHelperConfig({ ...example, audit })).toThrow(/audit/i);
});
