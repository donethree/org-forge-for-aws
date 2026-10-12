import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface MemberBaselineStackProps extends cdk.StackProps {
  orgInfraAccountId: string;
  /** Exact pipeline role ARNs to trust; falls back to account trust when absent. */
  trustedRoleArns?: string[];
}

/** Minimal member baseline: the org-infra-trusted deployment role. App pipelines (plan 05) extend from here. */
export class MemberBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MemberBaselineStackProps) {
    super(scope, id, props);
    const deploy = new iam.Role(this, 'OrgForgeMemberDeployRole', {
      roleName: 'OrgForgeMemberDeployRole',
      assumedBy:
        props.trustedRoleArns && props.trustedRoleArns.length > 0
          ? new iam.CompositePrincipal(...props.trustedRoleArns.map((arn) => new iam.ArnPrincipal(arn)))
          : new iam.AccountPrincipal(props.orgInfraAccountId),
      description: 'Assumed by org-infra automation to deploy member workloads',
    });
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: ['*'],
        conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
      }),
    );
    // TODO(plan-05): extend with app-pipeline deployment grants (ECR push/pull, Route53, service deploys).
    new cdk.CfnOutput(this, 'OrgForgeMemberDeployRoleArn', {
      value: deploy.roleArn,
      exportName: 'OrgForge-MemberDeployRoleArn',
    });
  }
}
