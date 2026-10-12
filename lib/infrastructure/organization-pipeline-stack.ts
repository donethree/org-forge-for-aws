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
  /** Fixed bus name so the source stack can target it before this deploys. */
  busName?: string;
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
    });
    key.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const artifacts = new s3.Bucket(this, 'OrgForgeArtifacts', {
      versioned: true,
      encryptionKey: key,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });
    artifacts.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    const validate = new codebuild.Project(this, 'OrgForgeValidate', {
      description: 'Validate organization config and synthesize (checks only, no mutations)',
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: { commands: ['pnpm install'] },
          build: { commands: ['pnpm config:check', 'pnpm synth'] },
        },
      }),
    });

    const deployBuild = new codebuild.Project(this, 'OrgForgeDeploy', {
      description: 'Deploy approved organization changes (phase-2 loop)',
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: { commands: ['pnpm install'] },
          build: { commands: ['npx tsx bin/phase2.ts'] },
        },
      }),
    });

    const pipelineRole = new iam.Role(this, 'OrgForgePipelineRole', {
      roleName: 'OrgForgePipelineRole',
      assumedBy: new iam.ServicePrincipal('codepipeline.amazonaws.com'),
    });
    artifacts.grantReadWrite(pipelineRole);

    const pipeline = new codepipeline.CfnPipeline(this, 'OrganizationPipeline', {
      name: 'OrgForgeOrganizationPipeline',
      roleArn: pipelineRole.roleArn,
      artifactStore: { type: 'S3', location: artifacts.bucketName, encryptionKey: { id: key.keyId, type: 'KMS' } },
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
                OutputArtifactName: 'SourceOutput',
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
              outputArtifacts: [{ name: 'ValidateOutput' }],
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
              inputArtifacts: [{ name: 'ValidateOutput' }],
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
    const pipelineArn = cdk.Stack.of(this).formatArn({
      service: 'codepipeline',
      resource: 'pipeline',
      resourceName: 'OrgForgeOrganizationPipeline',
      arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    });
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
    pipelineRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['codepipeline:StartPipelineExecution'], resources: [pipeline.ref] }),
    );

    const deployRole = new iam.Role(this, 'OrgForgePipelineDeployRole', {
      roleName: 'OrgForgePipelineDeployRole',
      assumedBy: new iam.ArnPrincipal(deployBuild.role!.roleArn),
      description: 'Assumed by the deploy build to deploy approved management stacks',
    });
    deployBuild.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [deployRole.roleArn] }),
    );
    // Management account is unknown at org-infra synth time; the role name is
    // fixed and the trust side constrains the exact CodeBuild role.
    deployBuild.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: ['arn:aws:iam::*:role/OrgForgeDeploymentRole'] }),
    );

    new cdk.CfnOutput(this, 'OrgForgePipelineDeployRoleArn', {
      value: deployRole.roleArn,
      exportName: 'OrgForge-PipelineDeployRoleArn',
    });
    new cdk.CfnOutput(this, 'OrgForgeRepositoryArn', { value: props.repositoryArn });
  }
}
