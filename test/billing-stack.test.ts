import { App } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { expect, test } from 'vitest';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';

function budgets(emails: string[], thresholds: number[]) {
  const stack = new OrgForgeBillingStack(new App({ autoSynth: false }), 'Billing', { alertEmails: emails, thresholdsUsd: thresholds });
  return stack.node.findAll().filter((n): n is CfnBudget => n instanceof CfnBudget);
}
test('budget construction preserves thresholds and email subscribers without rendering', () => {
  const nodes = budgets(['a@example.com', 'b@example.com'], [1, 10, 25]);
  expect(nodes).toHaveLength(3);
  expect(nodes.map((b) => b.budget)).toMatchObject([
    { budgetLimit: { amount: 1 } }, { budgetLimit: { amount: 10 } }, { budgetLimit: { amount: 25 } },
  ]);
  for (const node of nodes) {
    expect(node.budget).toMatchObject({ budgetType: 'COST', timeUnit: 'MONTHLY' });
    expect(node.notificationsWithSubscribers).toMatchObject([{ notification: { notificationType: 'ACTUAL', threshold: 100 },
      subscribers: [{ address: 'a@example.com', subscriptionType: 'EMAIL' }, { address: 'b@example.com', subscriptionType: 'EMAIL' }] }]);
  }
});
test('budget validation rejects empty inputs before resource construction', () => {
  expect(() => budgets([], [1])).toThrow(/email/i);
  expect(() => budgets(['a@example.com'], [])).toThrow(/threshold/i);
});
