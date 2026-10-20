import * as cdk from 'aws-cdk-lib';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { projectArtifactBucketName } from '../infrastructure/project-pipeline-stack.js';

export interface AppReposStackProps extends cdk.StackProps {
  projects: { key: string; repository: string | false }[];
  /** Pipeline account trusted to assume the per-repo read roles. */
  orgInfraAccountId: string;
  /** Exact pipeline role ARNs keyed by repo name; falls back to account trust when absent. */
  pipelineRoleArns?: Record<string, string>;
  /** Org-infra event bus ARN receiving repo push events. */
  orgInfraEventBusArn: string;
  /** Region of the org-infra artifact keys. */
  orgInfraRegion: string;
  /** Organization name slug; derives per-project artifact bucket ARNs. */
  organizationName: string;
  trackingBranch?: string;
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
    const trackingBranch = props.trackingBranch ?? 'main';
    const forwarder = new iam.Role(this, 'OrgForgeRepoEventForwarderRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com'),
      description: 'Forwards app-repo pushes to the org-infra event bus',
    });
    forwarder.addToPolicy(new iam.PolicyStatement({ actions: ['events:PutEvents'], resources: [props.orgInfraEventBusArn] }));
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
      const infraPrincipal = new iam.AccountPrincipal(props.orgInfraAccountId);
      const role = new iam.Role(this, `AppGitReadRole${titleCase(project.key)}`, {
        roleName: appGitReadRoleName(project.key),
        // Account principals exist once org-infra is created; exact role ARNs
        // gate the trust via conditions. Wave 1 deploys this stack before the
        // pipeline roles exist, so a role-ARN principal would be an
        // assumption target that does not resolve on first deploy.
        assumedBy:
          exactArn
            ? infraPrincipal.withConditions({
                StringEquals: { 'aws:PrincipalArn': [exactArn] },
              })
            : infraPrincipal,
        description: `Pipeline Git read for ${project.repository} (pull only)`,
      });
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ['codecommit:GitPull', 'codecommit:GetBranch', 'codecommit:GetCommit', 'codecommit:GetRepository', 'codecommit:ListBranches'],
          resources: [repo.repositoryArn],
        }),
      );
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ['codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive'],
          resources: [repo.repositoryArn],
        }),
      );
      const bucketArn = `arn:aws:s3:::${projectArtifactBucketName(props.organizationName, project.key)}`;
      role.addToPolicy(
        new iam.PolicyStatement({ actions: ['s3:GetObject', 's3:PutObject'], resources: [`${bucketArn}/*`] }),
      );
      role.addToPolicy(new iam.PolicyStatement({ actions: ['s3:ListBucket'], resources: [bucketArn] }));
      // Key side is admitted by the project pipeline key policy; identity side
      // is constrained to this project's artifact alias.
      role.addToPolicy(
        new iam.PolicyStatement({
          actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
          resources: [
            `arn:${cdk.Aws.PARTITION}:kms:${props.orgInfraRegion}:${props.orgInfraAccountId}:key/*`,
          ],
          conditions: {
            'ForAnyValue:StringEquals': {
              'kms:ResourceAliases': [`alias/${projectArtifactBucketName(props.organizationName, project.key)}`],
            },
          },
        }),
      );
      new events.CfnRule(this, `PushRule${titleCase(project.key)}`, {
        description: `Forward ${project.repository} pushes to the org-infra pipeline bus`,
        eventPattern: {
          source: ['aws.codecommit'],
          detail: {
            repositoryName: [project.repository],
            referenceType: ['branch'],
            referenceName: [trackingBranch],
          },
        },
        targets: [{ arn: props.orgInfraEventBusArn, id: 'OrgInfraBus', roleArn: forwarder.roleArn }],
      });
    }
  }
}
