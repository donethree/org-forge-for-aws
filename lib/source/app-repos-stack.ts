import * as cdk from 'aws-cdk-lib';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { projectArtifactBucketName } from '../infrastructure/project-pipeline-stack.js';
import { appGitReadRoleName, boundedName, projectPipelineRoleName } from '../config/names.js';
export { appGitReadRoleName } from '../config/names.js';

export interface AppReposStackProps extends cdk.StackProps {
  projects: { key: string; repository: string | false }[];
  /** Pipeline account trusted to assume the per-repo read roles. */
  orgInfraAccountId: string;
  /** Exact pipeline role ARNs keyed by repo name; defaults to the canonical project pipeline role. */
  pipelineRoleArns?: Record<string, string>;
  /** Org-infra event bus ARN receiving repo push events. */
  orgInfraEventBusArn: string;
  /** Region of the org-infra artifact keys. */
  orgInfraRegion: string;
  /** Organization name slug; derives per-project artifact bucket ARNs. */
  organizationName: string;
  trackingBranch?: string;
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
      const repo = new codecommit.Repository(this, boundedName('AppRepo', [project.key], 200, 'logical'), {
        repositoryName: project.repository,
        description: `Application source for ${project.key}`,
      });
      (repo.node.defaultChild as codecommit.CfnRepository).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      const exactArn = props.pipelineRoleArns?.[project.repository] ?? `arn:aws:iam::${props.orgInfraAccountId}:role/${projectPipelineRoleName(project.key)}`;
      const infraPrincipal = new iam.AccountPrincipal(props.orgInfraAccountId);
      const role = new iam.Role(this, boundedName('AppGitReadRole', [project.key], 200, 'logical'), {
        roleName: appGitReadRoleName(project.key),
        // Account principals exist once org-infra is created; exact role ARNs
        // gate the trust via conditions. Wave 1 deploys this stack before the
        // pipeline roles exist, so a role-ARN principal would be an
        // assumption target that does not resolve on first deploy.
        assumedBy: infraPrincipal.withConditions({ StringEquals: { 'aws:PrincipalArn': [exactArn] } }),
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
      new events.CfnRule(this, boundedName('PushRule', [project.key], 200, 'logical'), {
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
