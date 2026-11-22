import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { parseHelperConfig } from '../bin/support/organization-model.js';

test.each([2, 41])('helpers accept valid deployed organization names of %s characters', (length) => {
  const organizationName = 'o'.repeat(length);
  expect(parseHelperConfig({ ...example, organizationName }).organizationName).toBe(organizationName);
});
test.each([1, 42])('helpers reject organization names outside the deployed contract: %s characters', (length) => {
  expect(() => parseHelperConfig({ ...example, organizationName: 'o'.repeat(length) })).toThrow();
});
