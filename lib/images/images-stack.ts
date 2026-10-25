import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { boundedName, projectEcrRepositoryName } from '../config/names.js';
import { ECR_PUSH_ACTIONS, ECR_PULL_ACTIONS, type ProjectEcrAccess } from './ecr-access.js';
import { exactRoleAccount } from '../config/iam-role.js';

export interface ImagesStackProps extends cdk.StackProps {
  installationId: string;
  /** Project identity → exact active publisher/runtime role ARNs. */
  access: Record<string, ProjectEcrAccess>;
}

/** Central ECR namespaces: one immutable, retained repo per project, with push/pull fenced to that project. */
export class ImagesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ImagesStackProps) {
    super(scope, id, props);
    if (!/^org-forge:\d{12}:o-[a-z0-9]+$/.test(props.installationId)) throw new Error('images require an explicit native installation identity');
    for (const access of Object.values(props.access)) for (const arn of [...access.buildRoleArns, ...access.memberRoleArns, ...access.runtimeRoleArns]) exactRoleAccount(arn);
    for (const [key, access] of Object.entries(props.access)) {
      const repo = new ecr.Repository(this, boundedName('Repo', [key], 200, 'logical'), {
        repositoryName: projectEcrRepositoryName(key),
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 30, description: 'Keep the last 30 images' }],
      });
      repo.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      cdk.Tags.of(repo).add('org-forge:installation', props.installationId);
      cdk.Tags.of(repo).add('org-forge:project', key);
      new cdk.CfnOutput(this, boundedName('RepositoryUri', [key], 200, 'logical'), { value: repo.repositoryUri });
      const grant = (sid: string, roleArns: string[], actions: readonly string[]) => {
        if (!roleArns.length) return;
        repo.addToResourcePolicy(new iam.PolicyStatement({ sid, actions: [...actions],
          principals: [...new Set(roleArns.map(exactRoleAccount))].map((account) => new iam.AccountPrincipal(account)),
          conditions: { StringEquals: { 'aws:PrincipalArn': [...new Set(roleArns)].sort() } },
        }));
      };
      grant('OrgForgeBuildPush', access.buildRoleArns, ECR_PUSH_ACTIONS);
      grant('OrgForgeMemberPublish', access.memberRoleArns, [...new Set([...ECR_PUSH_ACTIONS, ...ECR_PULL_ACTIONS])]);
      grant('OrgForgeRuntimePull', access.runtimeRoleArns, ECR_PULL_ACTIONS);
    }
  }
}
