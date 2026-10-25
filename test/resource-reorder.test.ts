import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';

function budgets(thresholdsUsd: number[]) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  return Template.fromStack(new OrgForgeBillingStack(app, 'Billing', { alertEmails: ['billing@example.com'], thresholdsUsd })).toJSON();
}
function zones(parentDomains: string[]) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  return Template.fromStack(new CentralDomainStack(app, 'Dns', { parentDomains })).toJSON();
}
test('removing/reordering thresholds never changes surviving logical IDs or budget names', () => {
  const all = budgets([1, 10, 25]).Resources; const fewer = budgets([10, 25]).Resources;
  for (const [id, resource] of Object.entries(fewer)) expect(all[id]).toEqual(resource);
  expect(budgets([25, 1, 10]).Resources).toEqual(all);
  const decimal = budgets([1.25]);
  expect(Object.keys(decimal.Resources)[0]).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
  expect(Object.values(decimal.Resources)[0]).toMatchObject({ Properties: { Budget: { BudgetLimit: { Amount: 1.25, Unit: 'USD' } } } });
});
test.each([[1, Infinity], [1, 1.001], [1, NaN], [1, -1], [1, 1], [Number.MAX_SAFE_INTEGER]].map((thresholdsUsd) => ({ thresholdsUsd })))('invalid direct thresholds $thresholdsUsd are rejected before any budget resource is created', ({ thresholdsUsd }) => {
  const app = new App();
  expect(() => new OrgForgeBillingStack(app, 'Billing', { alertEmails: ['billing@example.com'], thresholdsUsd })).toThrow();
  expect(app.node.findAll().filter((c: any) => c.cfnResourceType === 'AWS::Budgets::Budget')).toHaveLength(0);
});
test('domain identities distinguish punctuation, canonicalize case/trailing dot and survive reordering', () => {
  const template = zones(['foo-bar.com', 'foo.bar.com']);
  expect(Object.keys(template.Resources)).toHaveLength(2);
  expect(Object.keys(template.Outputs)).toHaveLength(4);
  expect(zones(['FOO.BAR.com.', 'FOO-BAR.COM']).Resources).toEqual(template.Resources);
  expect(() => zones(['EXAMPLE.com.', 'example.com'])).toThrow(/duplicate/i);
});
test('nameserver outputs use the actual NameServers list, separately from hosted-zone IDs', () => {
  const template = zones(['example.com']);
  const [[zoneId]] = Object.entries(template.Resources);
  const outputs = Object.values(template.Outputs) as any[];
  expect(outputs).toHaveLength(2);
  expect(outputs.some((o) => JSON.stringify(o.Value) === JSON.stringify({ Ref: zoneId }))).toBe(true);
  expect(outputs.some((o) => JSON.stringify(o.Value) === JSON.stringify({ 'Fn::Join': [',', { 'Fn::GetAtt': [zoneId, 'NameServers'] }] }))).toBe(true);
});
