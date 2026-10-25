import * as cdk from 'aws-cdk-lib';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { organizationArtifactBucketName } from '../infrastructure/organization-pipeline-stack.js';

export interface SourceInfrastructureStackProps extends cdk.StackProps {
  organizationName: string;
  repositoryName?: string;
  trackingBranch?: string;
  /** EventBridge bus ARN in org-infra that receives repo push events. */
  orgInfraEventBusArn: string;
  /** org-infra account ID: the only trusted Git-read principal. */
  orgInfraAccountId: string;
  /** Org pipeline artifact bucket ARN (identity side of cross-account source). */
  artifactBucketArn: string;
  /** Region of the org artifact key (org-infra home region). */
  orgInfraRegion: string;
}

/** CodeCommit home for the organization repo, with a scoped cross-account read role and push trigger. */
export class SourceInfrastructureStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SourceInfrastructureStackProps) {
    super(scope, id, props);
    const repositoryName = props.repositoryName ?? 'organization';
    const trackingBranch = props.trackingBranch ?? 'main';

    const repo = new codecommit.Repository(this, 'OrganizationRepo', {
      repositoryName,
      description: `GitOps source for ${props.organizationName}`,
    });
    (repo.node.defaultChild as codecommit.CfnRepository).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const gitRead = new iam.Role(this, 'OrgForgeGitReadRole', {
      roleName: 'OrgForgeGitReadRole',
      assumedBy: new iam.AccountPrincipal(props.orgInfraAccountId).withConditions({
        StringEquals: { 'aws:PrincipalArn': `arn:aws:iam::${props.orgInfraAccountId}:role/OrgForgePipelineRole` },
      }),
      description: 'Cross-account Git read for the org-infra pipeline (pull only)',
    });
    gitRead.addToPolicy(
      new iam.PolicyStatement({
        actions: ['codecommit:GitPull', 'codecommit:GetBranch', 'codecommit:GetCommit', 'codecommit:GetRepository', 'codecommit:ListBranches'],
        resources: [repo.repositoryArn],
      }),
    );
    gitRead.addToPolicy(
      new iam.PolicyStatement({
        actions: ['codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive'],
        resources: [repo.repositoryArn],
      }),
    );
    gitRead.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [`${props.artifactBucketArn}/*`],
      }),
    );
    gitRead.addToPolicy(
      new iam.PolicyStatement({
        actions: ['s3:ListBucket'],
        resources: [props.artifactBucketArn],
      }),
    );
    // Key-side admission lives in the org pipeline key policy; identity side is
    // constrained to this org's key via the deterministic artifact alias.
    gitRead.addToPolicy(
      new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
        resources: [`arn:${cdk.Aws.PARTITION}:kms:${props.orgInfraRegion}:${props.orgInfraAccountId}:key/*`],
        conditions: { 'ForAnyValue:StringEquals': { 'kms:ResourceAliases': [`alias/${organizationArtifactBucketName(props.organizationName)}`] } },
      }),
    );

    const forwarder = new iam.Role(this, 'OrgForgeEventForwarderRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com'),
      description: 'Forwards organization-repo pushes to the org-infra event bus',
    });
    forwarder.addToPolicy(
      new iam.PolicyStatement({ actions: ['events:PutEvents'], resources: [props.orgInfraEventBusArn] }),
    );

    new events.CfnRule(this, 'OrganizationPushRule', {
      description: 'Forward organization-repo pushes to the org-infra pipeline bus',
      eventPattern: {
        source: ['aws.codecommit'],
        detail: {
          repositoryName: [repositoryName],
          referenceType: ['branch'],
          referenceName: [trackingBranch],
        },
      },
      targets: [{ arn: props.orgInfraEventBusArn, id: 'OrgInfraBus', roleArn: forwarder.roleArn }],
    });
  }
}
