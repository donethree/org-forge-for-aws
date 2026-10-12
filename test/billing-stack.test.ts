import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';

function synth(alertEmails: string[], thresholdsUsd: number[]) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeBillingStack(app, 'B', { alertEmails, thresholdsUsd });
  return Template.fromStack(stack);
}

test('three budgets with email subscribers', () => {
  const t = synth(['a@example.com', 'b@example.com'], [1, 10, 25]);
  const budgets = Object.values(t.findResources('AWS::Budgets::Budget')) as any[];
  expect(budgets).toHaveLength(3);
  const limits = budgets.map((b) => Number(b.Properties.Budget.BudgetLimit.Amount)).sort((a, b) => a - b);
  expect(limits).toEqual([1, 10, 25]);
  for (const budget of budgets) {
    expect(budget.Properties.Budget.BudgetType).toBe('COST');
    expect(budget.Properties.Budget.TimeUnit).toBe('MONTHLY');
    const notifications = budget.Properties.NotificationsWithSubscribers;
    expect(notifications).toHaveLength(1);
    expect(notifications[0].Notification.NotificationType).toBe('ACTUAL');
    expect(notifications[0].Notification.Threshold).toBe(100);
    const subscribers = notifications[0].Subscribers;
    expect(subscribers).toHaveLength(2);
    for (const subscriber of subscribers) {
      expect(subscriber.SubscriptionType).toBe('EMAIL');
    }
    expect(subscribers.map((s: any) => s.Address).sort()).toEqual(['a@example.com', 'b@example.com']);
  }
  const json = JSON.stringify(t.toJSON());
  expect(json).not.toContain('AWS::SNS::Topic');
  expect(json).not.toContain('AWS::SNS::Subscription');
});

test('custom thresholds respected', () => {
  const t = synth(['a@example.com'], [5]);
  const budgets = Object.values(t.findResources('AWS::Budgets::Budget')) as any[];
  expect(budgets).toHaveLength(1);
  expect(Number(budgets[0].Properties.Budget.BudgetLimit.Amount)).toBe(5);
});

test('empty thresholds throw', () => {
  expect(() => synth(['a@example.com'], [])).toThrow(/threshold/i);
});

test('empty emails throw', () => {
  expect(() => synth([], [5])).toThrow(/email/i);
});
