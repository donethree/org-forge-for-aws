import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { projectPipelineRoleName } from '../infrastructure/project-pipeline-stack.js';

export interface ImagesStackProps extends cdk.StackProps {
  projectKeys: string[];
  /** org-infra account: home of the per-project pipeline build roles. */
  orgInfraAccountId: string;
  /** Project key → member env account IDs holding that project's deploy roles. */
  memberAccounts: Record<string, string[]>;
}

const titleCase = (key: string) =>
  key
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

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
      const repo = new ecr.Repository(this, `Repo${titleCase(key)}`, {
        repositoryName: `org-forge/${key}`,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 30, description: 'Keep the last 30 images' }],
      });
      repo.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, `${titleCase(key)}RepositoryUri`, { value: repo.repositoryUri });
      const memberPrincipals = (props.memberAccounts[key] ?? []).map(
        (accountId) => new iam.ArnPrincipal(`arn:aws:iam::${accountId}:role/OrgForgeMemberDeployRole`),
      );
      repo.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: 'OrgForgePush',
          actions: PUSH_ACTIONS,
          principals: [new iam.ArnPrincipal(`arn:aws:iam::${props.orgInfraAccountId}:role/${projectPipelineRoleName(key)}`), ...memberPrincipals],
        }),
      );
      if (memberPrincipals.length > 0) {
        repo.addToResourcePolicy(
          new iam.PolicyStatement({
            sid: 'OrgForgePull',
            actions: PULL_ACTIONS,
            principals: memberPrincipals,
          }),
        );
      }
    }
  }
}
