import * as cdk from 'aws-cdk-lib';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface AppReposStackProps extends cdk.StackProps {
  projects: { key: string; repository: string | false }[];
  /** Pipeline account trusted to assume the per-repo read roles. */
  orgInfraAccountId: string;
  /** Exact pipeline role ARNs keyed by repo name; falls back to account trust when absent. */
  pipelineRoleArns?: Record<string, string>;
}

const titleCase = (key: string) =>
  key
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Deterministic per-repo pipeline read-role name (mirrored by the composer). */
export function appGitReadRoleName(projectKey: string): string {
  return `AppGitReadRole${titleCase(projectKey)}`;
}

/** One retained CodeCommit repo (+ scoped pull-only role) per project that wants one. */
export class AppReposStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: AppReposStackProps) {
    super(scope, id, props);
    for (const project of props.projects) {
      if (project.repository === false) continue;
      if (project.repository === 'organization') {
        throw new Error(`project ${project.key}: repository name 'organization' is reserved for the GitOps repo`);
      }
      const repo = new codecommit.Repository(this, `AppRepo${titleCase(project.key)}`, {
        repositoryName: project.repository,
        description: `Application source for ${project.key}`,
      });
      (repo.node.defaultChild as codecommit.CfnRepository).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      const exactArn = props.pipelineRoleArns?.[project.repository];
      const role = new iam.Role(this, `AppGitReadRole${titleCase(project.key)}`, {
        roleName: appGitReadRoleName(project.key),
        assumedBy: exactArn ? new iam.ArnPrincipal(exactArn) : new iam.AccountPrincipal(props.orgInfraAccountId),
        description: `Pipeline Git read for ${project.repository} (pull only)`,
      });
      role.addToPolicy(
        new iam.PolicyStatement({ actions: ['codecommit:GitPull', 'codecommit:GetBranch', 'codecommit:GetCommit'], resources: [repo.repositoryArn] }),
      );
    }
  }
}
