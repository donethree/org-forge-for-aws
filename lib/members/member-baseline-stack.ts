import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { projectEcrRepositoryName } from '../config/names.js';
import { exactRoleAccount } from '../config/iam-role.js';

export interface MemberBaselineStackProps extends cdk.StackProps {
  orgInfraAccountId: string;
  initializationMode: 'foundation' | 'project';
  projectKey?: string;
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
    if (!['foundation', 'project'].includes(props.initializationMode)) throw new Error('an explicit initialization mode (foundation or project) is required');
    const contextKey = this.node.tryGetContext('projectKey') as string | undefined;
    if (contextKey && props.projectKey && contextKey !== props.projectKey) throw new Error('project props/context disagree');
    const projectKey = props.projectKey ?? contextKey;
    if (props.initializationMode === 'foundation' && projectKey) throw new Error('foundation initialization cannot authorize a project context');
    if (props.initializationMode === 'project' && (!projectKey || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(projectKey))) throw new Error('project initialization requires a valid project key');
    if (props.initializationMode === 'project' && !Object.prototype.hasOwnProperty.call(props.buildRoleArnsByProject ?? {}, projectKey!)) {
      throw new Error(`unknown project context '${projectKey}': refusing account-wide deployment trust`);
    }
    const contextualArns = (projectKey ? (props.buildRoleArnsByProject?.[projectKey] ?? []) : []).filter(Boolean);
    if (contextualArns.some((arn) => exactRoleAccount(arn) !== props.orgInfraAccountId)) throw new Error('project build trust must use exact org-infra role ARNs');
    const allowedArns = props.initializationMode === 'foundation' ? [`arn:aws:iam::${props.orgInfraAccountId}:role/OrgForgeDeployBuildRole`] : contextualArns;
    const infraPrincipal = new iam.AccountPrincipal(props.orgInfraAccountId);
    const deploy = new iam.Role(this, 'OrgForgeMemberDeployRole', {
      roleName: 'OrgForgeMemberDeployRole',
      // Account principals exist once accounts are discovered; exact role ARNs
      // gate the trust via conditions (never nonexistent role principals).
      assumedBy:
        allowedArns.length > 0
          ? infraPrincipal.withConditions({
              StringEquals: { 'aws:PrincipalArn': allowedArns },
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
    new cdk.CfnOutput(this, 'OrgForgeMemberDeployRoleArn', {
      value: deploy.roleArn,
      exportName: 'OrgForge-MemberDeployRoleArn',
    });
  }
}
