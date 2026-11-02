import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as pipelines from 'aws-cdk-lib/pipelines';
import type { Construct } from 'constructs';
import { organizationArtifactBucketName } from '../config/names.js';
import { parsePipelineBinding, pipelineEnvironment, type OrganizationPipelineBinding } from './pipeline-binding.js';
export { organizationArtifactBucketName } from '../config/names.js';

export interface OrganizationPipelineStackProps extends StackProps {
  binding: OrganizationPipelineBinding;
  organizationName: string;
  artifactBucketName: string;
}

/** Self-updating org-infra pipeline; management reconciliation remains asset-free native SDK work. */
export class OrganizationPipelineStack extends Stack {
  constructor(scope: Construct, id: string, props: OrganizationPipelineStackProps) {
    const binding = parsePipelineBinding(props.binding);
    if (props.artifactBucketName !== organizationArtifactBucketName(props.organizationName)) throw new Error('organization artifact bucket identity disagrees with bound organization name');
    super(scope, id, { ...props, env: pipelineEnvironment(binding, props.env) });
    Tags.of(this).add('org-forge:installation', binding.installationId);
    this.templateOptions.metadata = { OrgForgePipeline: { binding, organizationName: props.organizationName } };
    const key = new kms.Key(this, 'OrgForgeArtifactKey', { enableKeyRotation: true, alias: `alias/${props.artifactBucketName}`, removalPolicy: RemovalPolicy.RETAIN });
    const artifacts = new s3.Bucket(this, 'OrgForgeArtifacts', { bucketName: props.artifactBucketName, versioned: true,
      encryptionKey: key, enforceSSL: true, blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, removalPolicy: RemovalPolicy.RETAIN });
    const buildRole = (name: string) => new iam.Role(this, name, { roleName: name, assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com') });
    const synthRole = buildRole('OrgForgePipelineSynthRole');
    const deployRole = buildRole('OrgForgeDeployBuildRole');
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [`arn:aws:iam::${binding.managementAccountId}:role/OrgForgeDeploymentRole`] }));
    const role = new iam.Role(this, 'OrgForgePipelineRole', { roleName: 'OrgForgePipelineRole', assumedBy: new iam.ServicePrincipal('codepipeline.amazonaws.com') });
    const underlying = new codepipeline.Pipeline(this, 'OrganizationPipeline', { pipelineName: 'OrgForgeOrganizationPipeline', role,
      artifactBucket: artifacts, pipelineType: codepipeline.PipelineType.V2, executionMode: codepipeline.ExecutionMode.QUEUED, usePipelineRoleForActions: true });
    underlying.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const repository = codecommit.Repository.fromRepositoryArn(this, 'OrganizationRepository', `arn:aws:codecommit:${binding.homeRegion}:${binding.orgInfraAccountId}:organization`);
    const source = pipelines.CodePipelineSource.codeCommit(repository, 'main');
    const installCommands = ['npm install --global pnpm@11.10.0', 'pnpm install --frozen-lockfile'];
    const runtime = codebuild.BuildSpec.fromObject({ phases: { install: { 'runtime-versions': { nodejs: 22 } } } });
    const pipeline = new pipelines.CodePipeline(this, 'Delivery', { codePipeline: underlying, selfMutation: true, cliVersion: '2.1145.0',
      cdkAssetsCliVersion: '4.8.0', usePipelineRoleForActions: true, publishAssetsInParallel: false,
      codeBuildDefaults: { buildEnvironment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 }, partialBuildSpec: runtime },
      synth: new pipelines.CodeBuildStep('Synth', { input: source, role: synthRole, installCommands,
        env: { ORG_FORGE_PIPELINE_BINDING: JSON.stringify(binding), ORG_FORGE_ORGANIZATION_NAME: props.organizationName },
        commands: ['pnpm config:check', 'pnpm exec cdk synth --app "pnpm exec tsx bin/organization-pipeline.ts" --no-lookups'], primaryOutputDirectory: 'cdk.out' }),
    });
    const approval = new pipelines.ManualApprovalStep('ApproveFoundation');
    const reconcile = new pipelines.CodeBuildStep('Reconcile', {
      input: source, role: deployRole, installCommands, commands: ['pnpm exec tsx bin/phase2.ts'], env: { ORG_FORGE_MANAGEMENT_ACCOUNT_ID: binding.managementAccountId },
    });
    reconcile.addStepDependency(approval);
    pipeline.addWave('Foundation', { pre: [approval], post: [reconcile] });
    pipeline.buildPipeline();
    const mutationRole = pipeline.selfMutationProject.role?.node.defaultChild;
    if (!(mutationRole instanceof iam.CfnRole)) throw new Error('self-mutation requires an owned concrete CodeBuild role');
    mutationRole.roleName = 'OrgForgePipelineSelfMutationRole';
    new CfnOutput(this, 'OrgForgeRepositoryArn', { value: repository.repositoryArn });
  }
}
