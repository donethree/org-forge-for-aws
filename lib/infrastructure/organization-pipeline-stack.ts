import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as pipelines from 'aws-cdk-lib/pipelines';
import type { Construct } from 'constructs';
import { organizationArtifactBucketName } from '../config/names.js';
import { parsePipelineBinding, pipelineEnvironment, type OrganizationPipelineBinding } from './pipeline-binding.js';
import { IMPORT_BUILD_ROLE, IMPORT_DEPLOYMENT_ROLE, type ImportedAccountDeclaration } from '../imports/contracts.js';
import { IMPORT_ACTION, IMPORT_BUILD_PROJECT, importPipelineMode } from '../imports/pipeline-gate.js';
import { addProjectAccessReconcilePolicy, createProjectAccessWriter } from './project-access-function.js';
export { organizationArtifactBucketName } from '../config/names.js';

export interface OrganizationPipelineStackProps extends StackProps {
  binding: OrganizationPipelineBinding;
  organizationName: string;
  artifactBucketName: string;
  importedAccounts?: readonly ImportedAccountDeclaration[];
  /** Only the offline self-mutation entry point publishes assets; native bootstrap is asset-free. */
  publishProjectAccess?: boolean;
}

/** Self-updating org-infra pipeline; management reconciliation remains asset-free native SDK work. */
export class OrganizationPipelineStack extends Stack {
  constructor(scope: Construct, id: string, props: OrganizationPipelineStackProps) {
    const binding = parsePipelineBinding(props.binding);
    if (props.artifactBucketName !== organizationArtifactBucketName(props.organizationName)) throw new Error('organization artifact bucket identity disagrees with bound organization name');
    super(scope, id, { ...props, env: pipelineEnvironment(binding, props.env) });
    Tags.of(this).add('org-forge:installation', binding.installationId);
    this.templateOptions.metadata = { OrgForgePipeline: { binding, organizationName: props.organizationName } };
    // No customer key: CodePipeline uses its default AWS-managed artifact encryption.
    const artifacts = new s3.Bucket(this, 'OrgForgeArtifacts', { bucketName: props.artifactBucketName, versioned: true,
      encryption: s3.BucketEncryption.S3_MANAGED, enforceSSL: true, blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, removalPolicy: RemovalPolicy.RETAIN });
    const buildRole = (name: string) => new iam.Role(this, name, { roleName: name, assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com') });
    const synthRole = buildRole('OrgForgePipelineSynthRole');
    const deployRole = buildRole('OrgForgeDeployBuildRole');
    deployRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [`arn:aws:iam::${binding.managementAccountId}:role/OrgForgeDeploymentRole`] }));
    const importMode = importPipelineMode(binding, props.importedAccounts);
    const importRole = binding.importControl || importMode !== 'skip' ? new iam.Role(this, IMPORT_BUILD_ROLE, { roleName: IMPORT_BUILD_ROLE,
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com').withConditions({ StringEquals: { 'aws:SourceAccount': binding.orgInfraAccountId },
        ArnEquals: { 'aws:SourceArn': `arn:aws:codebuild:${binding.homeRegion}:${binding.orgInfraAccountId}:project/${IMPORT_BUILD_PROJECT}` } }) }) : undefined;
    // With a legacy binding this grants no usable access until management
    // manually installs a destination role that trusts this build identity.
    importRole?.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'],
      resources: [`arn:aws:iam::${binding.managementAccountId}:role/${IMPORT_DEPLOYMENT_ROLE}`] }));
    importRole?.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks', 'cloudformation:GetTemplate', 'cloudformation:ListStackResources'],
      resources: [`arn:aws:cloudformation:${binding.homeRegion}:${binding.orgInfraAccountId}:stack/OrgForgeAccessStack/*`] }));
    const role = new iam.Role(this, 'OrgForgePipelineRole', { roleName: 'OrgForgePipelineRole', assumedBy: new iam.ServicePrincipal('codepipeline.amazonaws.com') });
    const underlying = new codepipeline.Pipeline(this, 'OrganizationPipeline', { pipelineName: 'OrgForgeOrganizationPipeline', role,
      artifactBucket: artifacts, crossAccountKeys: false, pipelineType: codepipeline.PipelineType.V2, executionMode: codepipeline.ExecutionMode.QUEUED,
      restartExecutionOnUpdate: true, usePipelineRoleForActions: true });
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
    const writer = props.publishProjectAccess ? createProjectAccessWriter(this, binding) : undefined;
    const reconcile = new pipelines.CodeBuildStep('Reconcile', {
      input: source, role: deployRole, installCommands, commands: [writer ? 'pnpm exec tsx bin/reconcile-project-access.ts' : 'pnpm exec tsx bin/reconcile-foundation.ts'],
      env: { ORG_FORGE_MANAGEMENT_ACCOUNT_ID: binding.managementAccountId, ORG_FORGE_ACCESS_REVISION: source.sourceAttribute('CommitId'), ...(writer ? {
        ORG_FORGE_PIPELINE_BINDING: JSON.stringify(binding), ORG_FORGE_ORGANIZATION_NAME: props.organizationName,
        ORG_FORGE_PROJECT_ACCESS_VERSION: writer.functionArn,
      } : {}) },
    });
    reconcile.addStepDependency(approval);
    const post = [reconcile];
    if (importRole && importMode !== 'skip') {
      const importAccounts = new pipelines.CodeBuildStep(IMPORT_ACTION, { input: source, role: importRole, projectName: IMPORT_BUILD_PROJECT,
        installCommands, commands: ['pnpm exec tsx bin/reconcile-imports.ts'], env: { ORG_FORGE_PIPELINE_BINDING: JSON.stringify(binding),
          ORG_FORGE_ORGANIZATION_NAME: props.organizationName, ORG_FORGE_IMPORT_REVISION: source.sourceAttribute('CommitId') } });
      importAccounts.addStepDependency(reconcile);
      post.push(importAccounts);
    }
    pipeline.addWave('Foundation', { pre: [approval], post });
    pipeline.buildPipeline();
    if (writer) {
      const project = reconcile.project.node.defaultChild;
      if (!(project instanceof codebuild.CfnProject)) throw new Error('project access requires the actual Reconcile build project');
      addProjectAccessReconcilePolicy(this, binding, deployRole.roleName, project.attrArn, writer.functionArn);
    }
    const mutationRole = pipeline.selfMutationProject.role?.node.defaultChild;
    if (!(mutationRole instanceof iam.CfnRole)) throw new Error('self-mutation requires an owned concrete CodeBuild role');
    mutationRole.roleName = 'OrgForgePipelineSelfMutationRole';
    new CfnOutput(this, 'OrgForgeRepositoryArn', { value: repository.repositoryArn });
  }
}
