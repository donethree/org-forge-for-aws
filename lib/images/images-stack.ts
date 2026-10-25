import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { boundedName, projectEcrRepositoryName } from '../config/names.js';

export interface ImagesStackProps extends cdk.StackProps {
  projectKeys: string[];
  /** org-infra account ID whose build roles are condition-gated to push. */
  orgInfraAccountId: string;
  /** Project key → member env account IDs holding that project's deploy roles. */
  memberAccounts: Record<string, string[]>;
  /** Project key → org-infra build role ARNs allowed to push. */
  buildRoleArns: Record<string, string[]>;
}

const PUSH_ACTIONS = [
  'ecr:BatchCheckLayerAvailability',
  'ecr:InitiateLayerUpload',
  'ecr:UploadLayerPart',
  'ecr:CompleteLayerUpload',
  'ecr:PutImage',
];
const PULL_ACTIONS = ['ecr:BatchCheckLayerAvailability', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'];

/** Central ECR namespaces: one immutable, retained repo per project, with push/pull fenced to that project. */
export class ImagesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ImagesStackProps) {
    super(scope, id, props);
    for (const key of props.projectKeys) {
      const repo = new ecr.Repository(this, boundedName('Repo', [key], 200, 'logical'), {
        repositoryName: projectEcrRepositoryName(key),
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 30, description: 'Keep the last 30 images' }],
      });
      repo.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, boundedName('RepositoryUri', [key], 200, 'logical'), { value: repo.repositoryUri });
      const buildArns = props.buildRoleArns[key] ?? [];
      const memberAccounts = props.memberAccounts[key] ?? [];
      const memberRoleArns = memberAccounts.map(
        (accountId) => `arn:aws:iam::${accountId}:role/OrgForgeMemberDeployRole`,
      );
      if (buildArns.length > 0) {
        repo.addToResourcePolicy(
          new iam.PolicyStatement({
            sid: 'OrgForgePush',
            actions: PUSH_ACTIONS,
            principals: [new iam.AccountPrincipal(props.orgInfraAccountId).withConditions({
              StringEquals: { 'aws:PrincipalArn': buildArns },
            })],
          }),
        );
      }
      if (memberAccounts.length > 0) {
        repo.addToResourcePolicy(
          new iam.PolicyStatement({
            sid: 'OrgForgePull',
            actions: PULL_ACTIONS,
            principals: memberAccounts.map(
              (accountId) => new iam.AccountPrincipal(accountId).withConditions({
                StringEquals: { 'aws:PrincipalArn': memberRoleArns },
              }),
            ),
          }),
        );
      }
    }
  }
}
