import { App, CfnOutput } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { CfnHostedZone } from 'aws-cdk-lib/aws-route53';
import { expect, test } from 'vitest';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';

function budgets(thresholdsUsd: number[]) {
  const stack = new OrgForgeBillingStack(new App({ autoSynth: false }), 'Billing', { alertEmails: ['billing@example.com'], thresholdsUsd });
  return Object.fromEntries(stack.node.findAll().filter((n): n is CfnBudget => n instanceof CfnBudget).map((n) => [stack.getLogicalId(n), n.budget]));
}
function zones(parentDomains: string[]) {
  const stack = new CentralDomainStack(new App({ autoSynth: false }), 'DNS', { parentDomains });
  return { stack, zones: Object.fromEntries(stack.node.findAll().filter((n): n is CfnHostedZone => n instanceof CfnHostedZone).map((n) => [stack.getLogicalId(n), n.name])) };
}
test('threshold reorder/removal preserves surviving constructor identities and budget names', () => {
  const all = budgets([1, 10, 25]); const fewer = budgets([10, 25]);
  for (const [id, budget] of Object.entries(fewer)) expect(all[id]).toEqual(budget);
  expect(budgets([25, 1, 10])).toEqual(all);
  expect(Object.values(budgets([1.25]))[0]).toMatchObject({ budgetLimit: { amount: 1.25, unit: 'USD' } });
});
test.each([[1, Infinity], [1, 1.001], [1, NaN], [1, -1], [1, 1], [Number.MAX_SAFE_INTEGER]].map((thresholdsUsd) => ({ thresholdsUsd })))('invalid direct thresholds are rejected before resource creation: $thresholdsUsd', ({ thresholdsUsd }) => {
  const app = new App({ autoSynth: false });
  expect(() => new OrgForgeBillingStack(app, 'Billing', { alertEmails: ['billing@example.com'], thresholdsUsd })).toThrow();
  expect(app.node.findAll().some((n) => n instanceof CfnBudget)).toBe(false);
});
test('canonical domains have stable distinct constructor identities and actual nameserver output bindings', () => {
  const first = zones(['foo-bar.com', 'foo.bar.com']);
  expect(Object.keys(first.zones)).toHaveLength(2);
  expect(zones(['FOO.BAR.com.', 'FOO-BAR.COM']).zones).toEqual(first.zones);
  expect(() => zones(['EXAMPLE.com.', 'example.com'])).toThrow(/duplicate/i);
  const { stack } = zones(['example.com']);
  const outputs = stack.node.findAll().filter((n): n is CfnOutput => n instanceof CfnOutput).map((n) => stack.resolve(n.value));
  expect(outputs).toHaveLength(2); expect(JSON.stringify(outputs)).toContain('NameServers');
});
