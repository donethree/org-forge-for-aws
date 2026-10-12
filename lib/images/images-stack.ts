import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import { Construct } from 'constructs';

export interface ImagesStackProps extends cdk.StackProps {
  projectKeys: string[];
}

const titleCase = (key: string) =>
  key
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Central ECR namespaces: one immutable, retained repo per project. */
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
    }
  }
}
