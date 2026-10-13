import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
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

/** Per-project pipeline: cross-account source, per-region beta deploys, approval gate, prod deploys. */
export class OrgForgeProjectPipelineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeProjectPipelineStackProps) {
    super(scope, id, props);
    const deployRoleName = props.deployRoleName ?? DEFAULT_DEPLOY_ROLE;
    const memberRole = (accountId: string) => `arn:aws:iam::${accountId}:role/${deployRoleName}`;

    const artifacts = new s3.Bucket(this, 'ProjectArtifacts', {
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });
    artifacts.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);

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
              OutputArtifactName: 'SourceOutput',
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
        const build = new codebuild.Project(this, `Deploy${env.label}${suffix}`, {          description: `Deploy ${props.project.key} ${env.key} in ${region}`,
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
              build: {
                commands: [
                  'C_CREDS=$(aws sts assume-role --role-arn "$MEMBER_ROLE_ARN" --role-session-name project-deploy --query "Credentials.[AccessKeyId,SecretAccessKey,SessionToken]" --output text)',
                  'export AWS_ACCESS_KEY_ID=$(echo "$C_CREDS" | cut -f1)',
                  'export AWS_SECRET_ACCESS_KEY=$(echo "$C_CREDS" | cut -f2)',
                  'export AWS_SESSION_TOKEN=$(echo "$C_CREDS" | cut -f3)',
                  'export AWS_REGION="$DEPLOY_REGION" AWS_DEFAULT_REGION="$DEPLOY_REGION"',
                  'unset AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN',
                  'npx cdk deploy --all --require-approval never --region "$DEPLOY_REGION"',
                ],
              },
            },
          }),
        });
        build.addToRolePolicy(
          new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [memberRole(props.accountIds[env.accountKey])] }),
        );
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

    const pipeline = new codepipeline.CfnPipeline(this, 'ProjectPipeline', {
      name: `OrgForge${props.project.key.charAt(0).toUpperCase() + props.project.key.slice(1)}Pipeline`,
      roleArn: pipelineRole.roleArn,
      artifactStore: { type: 'S3', location: artifacts.bucketName },
      stages,
    });
    pipeline.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
  }
}
