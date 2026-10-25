import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { projectEcrRepositoryName } from '../config/names.js';

export interface MemberBaselineStackProps extends cdk.StackProps {
  orgInfraAccountId: string;
  /** Exact build role ARNs per project; trusted under `-c projectKey=<key>` context. */
  buildRoleArnsByProject?: Record<string, string[]>;
  /** Images account hosting this project's ECR repo; grants skipped when absent. */
  imagesAccountId?: string;
  /** Region of the images account (repo ARNs need a literal region). */
  imagesRegion?: string;
}

/** Minimal member baseline: the org-infra-trusted deployment role. App pipelines (plan 05) extend from here. */
export class MemberBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MemberBaselineStackProps) {
    super(scope, id, props);
    const projectKey = this.node.tryGetContext('projectKey') as string | undefined;
    if (projectKey !== undefined && !Object.prototype.hasOwnProperty.call(props.buildRoleArnsByProject ?? {}, projectKey)) {
      throw new Error(`unknown project context '${projectKey}': refusing account-wide deployment trust`);
    }
    const contextualArns = (projectKey ? (props.buildRoleArnsByProject?.[projectKey] ?? []) : []).filter(Boolean);
    const infraPrincipal = new iam.AccountPrincipal(props.orgInfraAccountId);
    const deploy = new iam.Role(this, 'OrgForgeMemberDeployRole', {
      roleName: 'OrgForgeMemberDeployRole',
      // Account principals exist once accounts are discovered; exact role ARNs
      // gate the trust via conditions (never nonexistent role principals).
      assumedBy:
        contextualArns.length > 0
          ? infraPrincipal.withConditions({
              StringEquals: { 'aws:PrincipalArn': contextualArns },
            })
          : infraPrincipal,
      description: 'Assumed by org-infra automation to deploy member workloads',
    });
    if (projectKey !== undefined && contextualArns.length === 0) {
      (deploy.node.defaultChild as iam.CfnRole).assumeRolePolicyDocument = { Version: '2012-10-17',
        Statement: [{ Effect: 'Deny', Principal: { AWS: '*' }, Action: 'sts:AssumeRole' }] };
    }
    deploy.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: ['*'],
        conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } },
      }),
    );
    // Use modern CDK bootstrap roles in THIS account, not blanket workload
    // permissions. Their CloudFormation execution policy defines deployment power.
    deploy.addToPolicy(new iam.PolicyStatement({
      actions: ['sts:AssumeRole', 'sts:TagSession'],
      resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-*`],
    }));
    deploy.addToPolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [`arn:${this.partition}:ssm:*:${this.account}:parameter/cdk-bootstrap/hnb659fds/version`],
    }));
    // Project-scoped image grants: present only when the deploy passes
    // `-c projectKey=<key>` (per-project `cdk deploy`) alongside images props.
    // Offline synth and foundation accounts get no ECR grants.
    if (projectKey && props.imagesAccountId && props.imagesRegion) {
      const repoArn = `arn:aws:ecr:${props.imagesRegion}:${props.imagesAccountId}:repository/${projectEcrRepositoryName(projectKey)}`;
      deploy.addToPolicy(
        new iam.PolicyStatement({
          actions: [
            'ecr:BatchCheckLayerAvailability',
            'ecr:BatchGetImage',
            'ecr:GetDownloadUrlForLayer',
            'ecr:InitiateLayerUpload',
            'ecr:UploadLayerPart',
            'ecr:CompleteLayerUpload',
            'ecr:PutImage',
          ],
          resources: [repoArn],
        }),
      );
      deploy.addToPolicy(
        new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }),
      );
      deploy.addToPolicy(
        new iam.PolicyStatement({ actions: ['ec2:DescribeImages', 'ec2:DescribeSnapshots'], resources: ['*'] }),
      );
    }
    // TODO(plan-05): extend with app-pipeline deployment grants (Route53, service deploys). ECR + DescribeImages done above.
    new cdk.CfnOutput(this, 'OrgForgeMemberDeployRoleArn', {
      value: deploy.roleArn,
      exportName: 'OrgForge-MemberDeployRoleArn',
    });
  }
}
