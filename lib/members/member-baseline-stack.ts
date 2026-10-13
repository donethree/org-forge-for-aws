import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface MemberBaselineStackProps extends cdk.StackProps {
  orgInfraAccountId: string;
  /** Exact pipeline role ARNs to trust; falls back to account trust when absent. */
  trustedRoleArns?: string[];
  /** Images account hosting this project's ECR repo; grants skipped when absent. */
  imagesAccountId?: string;
  /** Region of the images account (repo ARNs need a literal region). */
  imagesRegion?: string;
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
    // Project-scoped image grants: present only when the deploy passes
    // `-c projectKey=<key>` (per-project `cdk deploy`) alongside images props.
    // Offline synth and foundation accounts get no ECR/Describe grants.
    const projectKey = this.node.tryGetContext('projectKey') as string | undefined;
    if (projectKey && props.imagesAccountId && props.imagesRegion) {
      const repoArn = `arn:aws:ecr:${props.imagesRegion}:${props.imagesAccountId}:repository/org-forge/${projectKey}`;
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
