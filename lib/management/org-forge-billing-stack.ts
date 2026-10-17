import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import { Construct } from 'constructs';
import { managementSynthesizer } from './management-synthesizer.js';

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
    props.thresholdsUsd.forEach((limit, index) => {
      new budgets.CfnBudget(this, `MonthlyBudget${index}`, {
        budget: {
          budgetName: `OrgForgeMonthly${limit}Usd`,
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
