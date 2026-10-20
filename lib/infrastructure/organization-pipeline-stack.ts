import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

export interface OrganizationPipelineStackProps extends cdk.StackProps {
  /** Cross-account CodeCommit read role ARN (source account). */
  gitReadRoleArn: string;
  /** Organization repo ARN (source account), surfaced for the orchestrator. */
  repositoryArn: string;
  repositoryName?: string;
  trackingBranch?: string;
  /** Source account ID: the only allowed bus PutEvents principal. */
  sourceAccountId: string;
  /** Native installation hint; future source revisions cannot erase deployment discovery. */
  managementAccountId?: string;
  /** Fixed bus name so the source stack can target it before this deploys. */
  busName?: string;
  /** Organization name slug; seeds the deterministic artifact bucket name. */
  organizationName: string;
  /** Deterministic artifact bucket name (cross-account policies need it upfront). */
  artifactBucketName: string;
}

export function organizationArtifactBucketName(organizationName: string): string {
  return `org-forge-artifacts-${organizationName}`;
}

/** Org pipeline in org-infra: cross-account source, validate build, trigger bus, deploy role. */
export class OrganizationPipelineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrganizationPipelineStackProps) {
    super(scope, id, props);
    const repositoryName = props.repositoryName ?? 'organization';
    const trackingBranch = props.trackingBranch ?? 'main';
    const busName = props.busName ?? 'org-forge-org-bus';

    const key = new kms.Key(this, 'OrgForgeArtifactKey', {
      enableKeyRotation: true,
      description: 'Org pipeline artifact encryption',
      alias: `alias/${props.artifactBucketName}`,
    });
    key.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSourceAccountReadRole',
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
        principals: [new iam.AccountPrincipal(props.sourceAccountId)],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.gitReadRoleArn } },
        resources: ['*'],
      }),
    );

    const artifacts = new s3.Bucket(this, 'OrgForgeArtifacts', {
      bucketName: props.artifactBucketName,
      versioned: true,
      encryptionKey: key,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });
    artifacts.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    artifacts.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSourceAccountReadRole',
        actions: ['s3:GetObject', 's3:PutObject'],
        principals: [new iam.AccountPrincipal(props.sourceAccountId)],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.gitReadRoleArn } },
        resources: [`${artifacts.bucketArn}/*`],
      }),
    );
    artifacts.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowSourceAccountListBucket',
        actions: ['s3:ListBucket'],
        principals: [new iam.AccountPrincipal(props.sourceAccountId)],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.gitReadRoleArn } },
        resources: [artifacts.bucketArn],
      }),
    );

    const validate = new codebuild.PipelineProject(this, 'OrgForgeValidate', {
      description: 'Validate organization config and synthesize (checks only, no mutations)',
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: { 'runtime-versions': { nodejs: 22 }, commands: ['npm install --global pnpm@11.10.0', 'pnpm install --frozen-lockfile'] },
          // Validate has no live ownership context. Deployment performs the
          // full native-context member synth after immutable identity checks.
          build: { commands: ['pnpm config:check', 'pnpm synth -c orgForgeBootstrap=true'] },
        },
      }),
    });

    const deployBuildRole = new iam.Role(this, 'OrgForgeDeployBuildRole', {
      roleName: 'OrgForgeDeployBuildRole',
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      description: 'Runs the phase-2 deploy loop for approved organization changes',
    });
    const deployBuild = new codebuild.PipelineProject(this, 'OrgForgeDeploy', {
      description: 'Deploy approved organization changes (phase-2 loop)',
      role: deployBuildRole,
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        environmentVariables: { ORG_FORGE_MANAGEMENT_ACCOUNT_ID: { value: props.managementAccountId ?? '' } },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: { 'runtime-versions': { nodejs: 22 }, commands: ['npm install --global pnpm@11.10.0', 'pnpm install --frozen-lockfile'] },
          build: { commands: ['pnpm exec tsx bin/phase2.ts'] },
        },
      }),
    });

    const pipelineRole = new iam.Role(this, 'OrgForgePipelineRole', {
      roleName: 'OrgForgePipelineRole',
      assumedBy: new iam.ServicePrincipal('codepipeline.amazonaws.com'),
    });
    artifacts.grantReadWrite(pipelineRole);
    pipelineRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds'],
        resources: [validate.projectArn, deployBuild.projectArn],
      }),
    );
    pipelineRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [props.gitReadRoleArn] }));
    for (const build of [validate, deployBuild]) {
      artifacts.grantReadWrite(build.role!);
      build.addToRolePolicy(
        new iam.PolicyStatement({ actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey'], resources: [key.keyArn] }),
      );
    }

    const pipeline = new codepipeline.CfnPipeline(this, 'OrganizationPipeline', {
      name: 'OrgForgeOrganizationPipeline',
      pipelineType: 'V2',
      executionMode: 'QUEUED',
      roleArn: pipelineRole.roleArn,
      artifactStore: { type: 'S3', location: artifacts.bucketName, encryptionKey: { id: key.keyArn, type: 'KMS' } },
      stages: [
        {
          name: 'Source',
          actions: [
            {
              name: 'Source',
              actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
              configuration: {
                RepositoryName: repositoryName,
                BranchName: trackingBranch,
                PollForSourceChanges: 'false',
              },
              roleArn: props.gitReadRoleArn,
              outputArtifacts: [{ name: 'SourceOutput' }],
              runOrder: 1,
            },
          ],
        },
        {
          name: 'Validate',
          actions: [
            {
              name: 'Validate',
              actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
              configuration: { ProjectName: validate.projectName },
              inputArtifacts: [{ name: 'SourceOutput' }],
              runOrder: 1,
            },
          ],
        },
        {
          name: 'Approval',
          actions: [
            {
              name: 'ApproveDeploy',
              actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' },
              runOrder: 1,
            },
          ],
        },
        {
          name: 'Deploy',
          actions: [
            {
              name: 'Deploy',
              actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
              configuration: { ProjectName: deployBuild.projectName },
              inputArtifacts: [{ name: 'SourceOutput' }],
              runOrder: 1,
            },
          ],
        },
      ],
    });
    pipeline.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const bus = new events.CfnEventBus(this, 'OrgForgeBus', { name: busName });
    new events.CfnEventBusPolicy(this, 'OrgForgeBusPolicy', {
      eventBusName: bus.ref,
      statementId: 'AllowSourceAccountPutEvents',
      statement: {
        Effect: 'Allow',
        Principal: { AWS: `arn:aws:iam::${props.sourceAccountId}:root` },
        Action: 'events:PutEvents',
        Resource: bus.attrArn,
      },
    });
    // EventBridge cannot assume the pipeline role (codepipeline-only trust):
    // dedicated trigger role with a single start-execution grant.
    // CodePipeline ARNs have no resource-type segment: arn:<part>:codepipeline:<region>:<acct>:<name>.
    const stackScope = cdk.Stack.of(this);
    const pipelineArn = `arn:${cdk.Aws.PARTITION}:codepipeline:${stackScope.region}:${stackScope.account}:OrgForgeOrganizationPipeline`;
    const triggerRole = new iam.Role(this, 'OrgForgeTriggerRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com'),
      description: 'Lets EventBridge start the organization pipeline',
    });
    triggerRole.addToPolicy(new iam.PolicyStatement({ actions: ['codepipeline:StartPipelineExecution'], resources: [pipelineArn] }));

    new events.CfnRule(this, 'OrganizationTriggerRule', {
      eventBusName: bus.ref,
      description: 'Start the organization pipeline on forwarded repo pushes',
      eventPattern: {
        source: ['aws.codecommit'],
        detail: { repositoryName: [repositoryName], referenceType: ['branch'], referenceName: [trackingBranch] },
      },
      targets: [{ arn: pipelineArn, id: 'OrganizationPipeline', roleArn: triggerRole.roleArn }],
    });

    // Direct chain: the deploy build assumes the management deployment role.
    // Management account is unknown at org-infra synth time; the role name is
    // fixed and the trust side constrains the exact CodeBuild role.
    deployBuild.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: ['arn:aws:iam::*:role/OrgForgeDeploymentRole'] }),
    );

    new cdk.CfnOutput(this, 'OrgForgeRepositoryArn', { value: props.repositoryArn });
  }
}
