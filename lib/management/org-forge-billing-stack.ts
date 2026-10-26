import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import { Construct } from 'constructs';
import { managementSynthesizer } from './management-synthesizer.js';
import { budgetCents } from '../config/schema.js';
import { boundedName, MONTHLY_BUDGET_PREFIX } from '../config/names.js';
import { z } from 'zod';

export function budgetLogicalId(amount: number): string {
  return boundedName('MonthlyBudget', [String(budgetCents(amount))], 200, 'logical');
}

export interface OrgForgeBillingStackProps extends cdk.StackProps {
  alertEmails: string[];
  thresholdsUsd: number[];
}

/** Monthly actual-spend budgets with direct email subscribers (no SNS). */
export class OrgForgeBillingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeBillingStackProps) {
    super(scope, id, {
      synthesizer: managementSynthesizer(),
      ...props,
    });
    if (props.thresholdsUsd.length === 0) {
      throw new Error('at least one billing threshold is required: budgets with no limit notify no one');
    }
    if (props.alertEmails.length === 0) {
      throw new Error('at least one billing alert email is required: budgets without subscribers notify no one');
    }
    const cents = props.thresholdsUsd.map(budgetCents);
    if (new Set(cents).size !== cents.length) throw new Error('duplicate billing threshold');
    z.array(z.string().email()).parse(props.alertEmails);
    props.thresholdsUsd.forEach((limit) => {
      new budgets.CfnBudget(this, budgetLogicalId(limit), {
        budget: {
          budgetName: boundedName(MONTHLY_BUDGET_PREFIX, [String(budgetCents(limit)), 'Cents'], 100, 'stage'),
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: limit, unit: 'USD' },
        },
        notificationsWithSubscribers: [
          {
            notification: {
              comparisonOperator: 'GREATER_THAN',
              threshold: 100,
              thresholdType: 'PERCENTAGE',
              notificationType: 'ACTUAL',
            },
            subscribers: props.alertEmails.map((address) => ({ subscriptionType: 'EMAIL', address })),
          },
        ],
      });
    });
  }
}
