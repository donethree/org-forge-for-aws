import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { projectHasPipeline } from '../pipeline/target-selection.js';
import type { ProjectConfig } from '../config/schema.js';

export interface OrgForgeProjectPipelineStackProps extends cdk.StackProps {
  project: ProjectConfig;
  homeRegion: string;
  /** Env key (beta/prod/sandbox name) → account ID. */
  accountIds: Record<string, string>;
  appRepositoryName: string;
  appRepositoryArn: string;
  appGitReadRoleArn: string;
  deployRoleName?: string;
  /** Images account holding this project's ECR repo; push grants skipped when empty. */
  imagesAccountId?: string;
  /** Deterministic artifact bucket name (cross-account policies need it upfront). */
  artifactBucketName: string;
  /** Source account holding the app repo and read role (bucket+key admission). */
  sourceAccountId: string;
  /** Shared org bus (org-infra account) that forwards repo pushes to this pipeline. */
  busName?: string;
}

/** Deterministic per-project artifact bucket (shared naming with app read roles). */
export function projectArtifactBucketName(organizationName: string, projectKey: string): string {
  return `org-forge-artifacts-${organizationName}-${projectKey}`;
}

/** Fixed deploy-role name in every member account (overridable per stack). */
const DEFAULT_DEPLOY_ROLE = 'OrgForgeMemberDeployRole';

const regionSuffix = (region: string) =>
  region
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Fixed pipeline role name per project (lets source trust exact ARNs). */
export function projectPipelineRoleName(projectKey: string): string {
  const pascal = projectKey
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return `OrgForgeProjectPipelineRole${pascal}`;
}

/** Deterministic CodeBuild role name for one project env in one region. */
export function projectBuildRoleName(projectKey: string, envLabel: string, region: string): string {
  const pascal = (value: string) =>
    value
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('');
  return `OrgForgeProjectBuildRole${pascal(projectKey)}${pascal(envLabel)}${regionSuffix(region)}`;
}

/** All build role ARNs for a project (every enabled env × region). */
export function projectBuildRoleArns(project: ProjectConfig, orgInfraAccountId: string, homeRegion: string): string[] {
  if (!projectHasPipeline(project)) return [];
  const envs: { label: string; regions?: string[]; enabled?: boolean }[] = [
    ...(project.environments.beta ? [{ label: 'Beta', regions: project.environments.beta.deployRegions, enabled: project.environments.beta.enabled }] : []),
    ...(project.environments.prod ? [{ label: 'Prod', regions: project.environments.prod.deployRegions, enabled: project.environments.prod.enabled }] : []),
    ...(project.environments.sandbox ?? []).map((s) => ({ label: `Sandbox${s.name}`, regions: s.deployRegions, enabled: s.enabled })),
  ];
  return envs
    .filter((env) => env.enabled)
    .flatMap((env) => {
      const regions = env.regions && env.regions.length > 0 ? env.regions : [homeRegion];
      return regions.map((region) => `arn:aws:iam::${orgInfraAccountId}:role/${projectBuildRoleName(project.key, env.label, region)}`);
    });
}

/** Per-project pipeline: cross-account source, per-region beta deploys, approval gate, prod deploys. */
export class OrgForgeProjectPipelineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeProjectPipelineStackProps) {
    super(scope, id, props);
    if (!projectHasPipeline(props.project)) return;
    const deployRoleName = props.deployRoleName ?? DEFAULT_DEPLOY_ROLE;
    const memberRole = (accountId: string) => `arn:aws:iam::${accountId}:role/${deployRoleName}`;

    // Cross-account CodeCommit sources require a customer-managed artifact key:
    // SSE-S3 keys are not shared across accounts for CodePipeline.
    const artifactKey = new kms.Key(this, 'ProjectArtifactKey', {
      enableKeyRotation: true,
      description: `${props.project.key} artifact encryption`,
      alias: `alias/${props.artifactBucketName}`,
    });
    artifactKey.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    artifactKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowAppReadRole',
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
        principals: [new iam.AccountPrincipal(props.sourceAccountId)],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.appGitReadRoleArn } },
        resources: ['*'],
      }),
    );

    const artifacts = new s3.Bucket(this, 'ProjectArtifacts', {
      bucketName: props.artifactBucketName,
      versioned: true,
      encryptionKey: artifactKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });
    artifacts.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    const sourcePrincipal = new iam.AccountPrincipal(props.sourceAccountId);
    artifacts.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowAppReadRole',
        actions: ['s3:GetObject', 's3:PutObject'],
        principals: [sourcePrincipal],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.appGitReadRoleArn } },
        resources: [`${artifacts.bucketArn}/*`],
      }),
    );
    artifacts.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowAppReadRoleListBucket',
        actions: ['s3:ListBucket'],
        principals: [sourcePrincipal],
        conditions: { StringEquals: { 'aws:PrincipalArn': props.appGitReadRoleArn } },
        resources: [artifacts.bucketArn],
      }),
    );

    const pipelineRole = new iam.Role(this, 'ProjectPipelineRole', {
      roleName: projectPipelineRoleName(props.project.key),
      assumedBy: new iam.ServicePrincipal('codepipeline.amazonaws.com'),
    });
    artifacts.grantReadWrite(pipelineRole);

    const envs: { key: string; label: string; accountKey: string; regions?: string[] }[] = [
      ...(props.project.environments.beta?.enabled ? [{ key: 'beta', label: 'Beta', accountKey: 'beta', regions: props.project.environments.beta.deployRegions }] : []),
      ...(props.project.environments.prod?.enabled ? [{ key: 'prod', label: 'Prod', accountKey: 'prod', regions: props.project.environments.prod.deployRegions }] : []),
      ...(props.project.environments.sandbox ?? [])
        .filter((s) => s.enabled)
        .map((s) => ({ key: s.name, label: `Sandbox${s.name}`, accountKey: s.name, regions: s.deployRegions })),
    ];
    interface PipelineStage {
      name: string;
      // Structural L1 shape; assigned into CfnPipeline stages below.
      actions: any[];
    }
    const stages: PipelineStage[] = [
      {
        name: 'Source',
        actions: [
          {
            name: 'Source',
            actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
            configuration: {
              RepositoryName: props.appRepositoryName,
              BranchName: 'main',
              PollForSourceChanges: 'false',
            },
            roleArn: props.appGitReadRoleArn,
            outputArtifacts: [{ name: 'SourceOutput' }],
            runOrder: 1,
          },
        ],
      },
    ];
    for (const env of envs) {
      const regions = env.regions && env.regions.length > 0 ? env.regions : [props.homeRegion];
      if (env.key === 'prod' && props.project.pipeline.requireProductionApproval) {
        stages.push({
          name: 'Approval',
          actions: [
            {
              name: 'ApproveProduction',
              actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' },
              runOrder: 1,
            },
          ],
        });
      }
      for (const region of regions) {
        const suffix = regionSuffix(region);
        const stageName = regions.length > 1 ? `${env.label}${suffix}` : env.label;
        const buildRole = new iam.Role(this, `DeployRole${env.label}${suffix}`, {
          roleName: projectBuildRoleName(props.project.key, env.label, region),
          assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
          description: `Deploy ${props.project.key} ${env.key} in ${region}`,
        });
        const build = new codebuild.PipelineProject(this, `Deploy${env.label}${suffix}`, {
          description: `Deploy ${props.project.key} ${env.key} in ${region}`,
          role: buildRole,
          environment: {
            buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
            environmentVariables: {
              MEMBER_ROLE_ARN: { value: memberRole(props.accountIds[env.accountKey]) },
              DEPLOY_REGION: { value: region },
            },
          },
          buildSpec: codebuild.BuildSpec.fromObject({
            version: '0.2',
            phases: {
              install: {
                'runtime-versions': { nodejs: 22 },
                commands: [
                  'npm install --global pnpm@11.10.0',
                  'if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi',
                  `node -e "if (!require('aws-cdk/package.json').version.startsWith('2.')) throw new Error('project must declare aws-cdk v2 locally')"`,
                ],
              },
              build: {
                commands: [
                  'C_CREDS=$(aws sts assume-role --role-arn "$MEMBER_ROLE_ARN" --role-session-name project-deploy --query "Credentials.[AccessKeyId,SecretAccessKey,SessionToken]" --output text)',
                  'export AWS_ACCESS_KEY_ID=$(echo "$C_CREDS" | cut -f1)',
                  'export AWS_SECRET_ACCESS_KEY=$(echo "$C_CREDS" | cut -f2)',
                  'export AWS_SESSION_TOKEN=$(echo "$C_CREDS" | cut -f3)',
                  'export AWS_REGION="$DEPLOY_REGION" AWS_DEFAULT_REGION="$DEPLOY_REGION"',
                  'unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN',
                  'pnpm exec cdk synth',
                  'pnpm exec cdk deploy --all --require-approval never --region "$DEPLOY_REGION"',
                ],
              },
            },
          }),
        });
        build.addToRolePolicy(
          new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [memberRole(props.accountIds[env.accountKey])] }),
        );
        artifacts.grantReadWrite(build.role!);
        if (props.imagesAccountId) {
          const repoArn = `arn:aws:ecr:${props.homeRegion}:${props.imagesAccountId}:repository/org-forge/${props.project.key}`;
          build.addToRolePolicy(
            new iam.PolicyStatement({
              actions: [
                'ecr:BatchCheckLayerAvailability',
                'ecr:InitiateLayerUpload',
                'ecr:UploadLayerPart',
                'ecr:CompleteLayerUpload',
                'ecr:PutImage',
              ],
              resources: [repoArn],
            }),
          );
          // GetAuthorizationToken cannot be resource-scoped (AWS requires *).
          build.addToRolePolicy(new iam.PolicyStatement({ actions: ['ecr:GetAuthorizationToken'], resources: ['*'] }));
        }
        stages.push({
          name: stageName,
          actions: [
            {
              name: `Deploy${stageName}`,
              actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
              configuration: { ProjectName: build.projectName },
              inputArtifacts: [{ name: 'SourceOutput' }],
              runOrder: 1,
            },
          ],
        });
      }
    }

    const builds = Object.values(
      this.node.findAll().filter((c) => c instanceof codebuild.Project),
    ) as codebuild.Project[];
    pipelineRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds'],
        resources: builds.map((b) => b.projectArn),
      }),
    );
    pipelineRole.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [props.appGitReadRoleArn] }));

    const pipelineName = `OrgForge${props.project.key.charAt(0).toUpperCase() + props.project.key.slice(1)}Pipeline`;
    const pipeline = new codepipeline.CfnPipeline(this, 'ProjectPipeline', {
      name: pipelineName,
      roleArn: pipelineRole.roleArn,
      artifactStore: { type: 'S3', location: artifacts.bucketName, encryptionKey: { id: artifactKey.keyArn, type: 'KMS' } },
      stages,
    });
    pipeline.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

    // The org bus only forwards; each project owns a receiving rule so pushes
    // for its repo start this pipeline and nothing else.
    const stackScope = cdk.Stack.of(this);
    const pipelineArn = `arn:${cdk.Aws.PARTITION}:codepipeline:${stackScope.region}:${stackScope.account}:${pipelineName}`;
    const triggerRole = new iam.Role(this, 'ProjectPipelineTriggerRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com'),
      description: `Lets EventBridge start ${pipelineName}`,
    });
    triggerRole.addToPolicy(
      new iam.PolicyStatement({ actions: ['codepipeline:StartPipelineExecution'], resources: [pipelineArn] }),
    );
    new events.CfnRule(this, 'ProjectReceivingRule', {
      eventBusName: props.busName ?? 'org-forge-org-bus',
      description: `Start ${pipelineName} on forwarded repo pushes`,
      eventPattern: {
        source: ['aws.codecommit'],
        detail: { repositoryName: [props.appRepositoryName], referenceType: ['branch'], referenceName: ['main'] },
      },
      targets: [{ arn: pipelineArn, id: 'ProjectPipeline', roleArn: triggerRole.roleArn }],
    });
  }
}
