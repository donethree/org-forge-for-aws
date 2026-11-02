import * as iam from 'aws-cdk-lib/aws-iam';
import { deliveryAuthorizationDigest, parseDeliveryContract } from './contract.js';
import { deliveryNames } from './names.js';
import type { ProjectDeliveryContract } from './types.js';

export type DeliveryActor = 'author' | 'initializer' | 'runtime' | 'cfn-execution';
const allow = (actions: string[], resources: string[], conditions?: Record<string, any>) => new iam.PolicyStatement({ actions, resources, conditions });
const deny = (actions: string[], resources: string[], conditions?: Record<string, any>) => new iam.PolicyStatement({ effect: iam.Effect.DENY, actions, resources, conditions });
const repositoryRead = ['codecommit:GitPull', 'codecommit:GetRepository', 'codecommit:GetBranch', 'codecommit:GetCommit', 'codecommit:BatchGetCommits', 'codecommit:GetFolder', 'codecommit:GetFile', 'codecommit:GetBlob', 'codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive'];
const cfnWriteWithRole = ['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:CreateChangeSet', 'cloudformation:DeleteStack', 'cloudformation:ContinueUpdateRollback', 'cloudformation:RollbackStack'];
const cfnRead = ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:DescribeStackResources', 'cloudformation:ListStackResources', 'cloudformation:GetTemplate', 'cloudformation:DescribeChangeSet', 'cloudformation:ListChangeSets'];
const keyActions = ['kms:DescribeKey', 'kms:GetKeyPolicy', 'kms:PutKeyPolicy', 'kms:EnableKey', 'kms:DisableKey', 'kms:EnableKeyRotation', 'kms:DisableKeyRotation', 'kms:GetKeyRotationStatus', 'kms:UpdateKeyDescription', 'kms:ScheduleKeyDeletion', 'kms:ListResourceTags', 'kms:TagResource', 'kms:UntagResource', 'kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:CreateAlias', 'kms:UpdateAlias', 'kms:DeleteAlias'];
const identityTags = ['org-forge:installation', 'org-forge:project'];

function coordinates(c: ProjectDeliveryContract) {
  const { accountId, homeRegion } = c.source; const n = deliveryNames(c.installationId, c.projectKey);
  const regional = (service: string, resource: string) => `arn:aws:${service}:*:${accountId}:${resource}`;
  const role = `arn:aws:iam::${accountId}:role/${c.pipeline.stackPrefix}*`;
  const policy = `arn:aws:iam::${accountId}:policy/${c.pipeline.stackPrefix}*`;
  const stack = regional('cloudformation', `stack/${c.pipeline.stackPrefix}*/*`);
  const protectedStacks = [c.source.foundationStackName, n.initializerStackName].map((name) => regional('cloudformation', `stack/${name}/*`));
  const bucket = `arn:aws:s3:::${c.pipeline.stackPrefix.toLowerCase()}*`;
  const bootstrapBuckets = Object.values(c.bootstrap).map((t) => `arn:aws:s3:::${t.bucketName}`);
  const assume = [...Object.values(c.bootstrap), ...Object.values(c.members).flatMap((m) => Object.values(m.bootstrap))]
    .flatMap((t) => [t.deployRoleArn, t.fileRoleArn, t.imageRoleArn, t.lookupRoleArn]);
  const resourceTags = { 'aws:ResourceTag/org-forge:installation': c.installationId, 'aws:ResourceTag/org-forge:project': c.projectKey };
  const requestTags = { 'aws:RequestTag/org-forge:installation': c.installationId, 'aws:RequestTag/org-forge:project': c.projectKey };
  return { n, role, policy, stack, protectedStacks, bucket, bootstrapBuckets, assume, regional, resourceTags, requestTags,
    foundation: `arn:aws:cloudformation:${homeRegion}:${accountId}:stack/${c.source.foundationStackName}/*`,
    key: regional('kms', 'key/*'), alias: regional('kms', `alias/${c.pipeline.stackPrefix.toLowerCase()}*`) };
}

/** Non-negotiable fences shared by the protected caller and generated-role ceiling. */
function fences(c: ProjectDeliveryContract): iam.PolicyStatement[] {
  const p = coordinates(c);
  return [
    deny(['iam:DeleteRolePermissionsBoundary'], ['*']),
    deny(['iam:CreateRole', 'iam:PutRolePermissionsBoundary'], [p.role], { StringNotEquals: { 'iam:PermissionsBoundary': c.boundaryArn } }),
    deny(['iam:UntagRole', 'kms:UntagResource'], ['*'], { 'ForAnyValue:StringEquals': { 'aws:TagKeys': identityTags } }),
    ...Object.entries(p.requestTags).map(([key, value]) => deny(['iam:TagRole', 'kms:TagResource'], ['*'], { StringNotEqualsIfExists: { [key]: value }, Null: { [key]: 'false' } })),
    new iam.PolicyStatement({ effect: iam.Effect.DENY, notActions: ['cloudformation:Describe*', 'cloudformation:Get*', 'cloudformation:List*'], resources: p.protectedStacks }),
    deny(['iam:PassRole'], [p.role], { StringNotEquals: { 'iam:PassedToService': ['codebuild.amazonaws.com', 'codepipeline.amazonaws.com', 'events.amazonaws.com'] } }),
    deny(['codepipeline:*', 'codebuild:*', 'events:*', 'logs:*', 'kms:*', 'cloudformation:*', 'ssm:*', 'ecr:*'], ['*'], { StringNotEquals: { 'aws:RequestedRegion': c.source.regions } }),
  ];
}

function artifactAccess(c: ProjectDeliveryContract): iam.PolicyStatement[] {
  const p = coordinates(c);
  return [allow(['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'], [p.bucket, ...p.bootstrapBuckets]),
    allow(['s3:GetObject*', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'], [p.bucket + '/*', ...p.bootstrapBuckets.map((b) => b + '/*')]),
    allow(['kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:DescribeKey'], [p.key], { StringEquals: p.resourceTags })];
}

function callerStatements(c: ProjectDeliveryContract): iam.PolicyStatement[] {
  const p = coordinates(c);
  return [allow(cfnRead, [p.stack]), allow(['cloudformation:DescribeStacks'], [p.foundation]),
    ...Object.entries(c.bootstrap).map(([region, t]) => allow(cfnWriteWithRole, [`arn:aws:cloudformation:${region}:${c.source.accountId}:stack/${c.pipeline.stackPrefix}*/*`], { StringEquals: { 'cloudformation:RoleArn': t.cfnExecutionRoleArn } })),
    allow(['cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:TagResource', 'cloudformation:UntagResource'], [p.stack]),
    allow(['iam:PassRole'], Object.values(c.bootstrap).map((t) => t.cfnExecutionRoleArn), { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } }),
    allow(['sts:AssumeRole', 'sts:TagSession'], p.assume),
    allow(['sts:AssumeRole'], [`arn:aws:iam::${c.source.accountId}:role/${c.pipeline.stackPrefix}*`]),
    allow(['ssm:GetParameter'], c.source.regions.map((r) => `arn:aws:ssm:${r}:${c.source.accountId}:parameter/cdk-bootstrap/${p.n.qualifier}/version`)),
    allow(['codepipeline:StartPipelineExecution', 'codepipeline:GetPipeline', 'codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution'], [p.regional('codepipeline', c.pipeline.name)]),
    allow(['codebuild:StartBuild', 'codebuild:StopBuild', 'codebuild:BatchGetBuilds', 'codebuild:BatchGetProjects'], [p.regional('codebuild', `project/${c.pipeline.stackPrefix}*`)]),
    allow(['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'logs:GetLogEvents'], [p.regional('logs', `log-group:/aws/codebuild/${c.pipeline.stackPrefix}*`)]),
    ...artifactAccess(c)];
}

function providerStatements(c: ProjectDeliveryContract): iam.PolicyStatement[] {
  const p = coordinates(c);
  return [
    allow(['codepipeline:CreatePipeline', 'codepipeline:UpdatePipeline', 'codepipeline:DeletePipeline', 'codepipeline:GetPipeline', 'codepipeline:GetPipelineState', 'codepipeline:DisableStageTransition', 'codepipeline:EnableStageTransition', 'codepipeline:StartPipelineExecution', 'codepipeline:TagResource', 'codepipeline:UntagResource', 'codepipeline:ListTagsForResource'], [p.regional('codepipeline', `${c.pipeline.stackPrefix}*`)]),
    allow(['codebuild:CreateProject', 'codebuild:UpdateProject', 'codebuild:DeleteProject', 'codebuild:BatchGetProjects'], [p.regional('codebuild', `project/${c.pipeline.stackPrefix}*`)]),
    allow(['events:PutRule', 'events:DescribeRule', 'events:DeleteRule', 'events:PutTargets', 'events:RemoveTargets', 'events:ListTargetsByRule', 'events:TagResource', 'events:UntagResource', 'events:ListTagsForResource'], [p.regional('events', `rule/${c.pipeline.stackPrefix}*`)]),
    // S3 names are the creation/ownership fence; the provider applies tags after
    // CreateBucket. Never grant creation or bucket policy writes on Resource:*.
    allow(['s3:CreateBucket', 's3:DeleteBucket', 's3:ListBucket', 's3:Get*', 's3:ListTagsForResource', 's3:PutBucketTagging', 's3:TagResource', 's3:UntagResource', 's3:PutEncryptionConfiguration', 's3:PutBucketPublicAccessBlock', 's3:PutBucketVersioning', 's3:PutBucketOwnershipControls', 's3:PutLifecycleConfiguration', 's3:PutBucketPolicy', 's3:DeleteBucketPolicy'], [p.bucket]),
    allow(['kms:CreateKey'], ['*'], { StringEquals: p.requestTags }),
    allow(keyActions, [p.key], { StringEquals: p.resourceTags }),
    allow(['kms:CreateAlias', 'kms:UpdateAlias', 'kms:DeleteAlias'], [p.alias]), allow(['kms:ListAliases'], ['*']),
    allow(['iam:CreateRole', 'iam:PutRolePermissionsBoundary'], [p.role], { StringEquals: { 'iam:PermissionsBoundary': c.boundaryArn } }),
    allow(['iam:GetRole', 'iam:DeleteRole', 'iam:UpdateRole', 'iam:UpdateRoleDescription', 'iam:UpdateAssumeRolePolicy', 'iam:PutRolePolicy', 'iam:GetRolePolicy', 'iam:DeleteRolePolicy', 'iam:AttachRolePolicy', 'iam:DetachRolePolicy', 'iam:ListAttachedRolePolicies', 'iam:ListRolePolicies', 'iam:TagRole', 'iam:UntagRole'], [p.role]),
    allow(['iam:CreatePolicy', 'iam:GetPolicy', 'iam:GetPolicyVersion', 'iam:ListPolicyVersions', 'iam:CreatePolicyVersion', 'iam:DeletePolicyVersion', 'iam:DeletePolicy', 'iam:ListEntitiesForPolicy'], [p.policy]),
    allow(['iam:PassRole'], [p.role], { StringEquals: { 'iam:PassedToService': ['codebuild.amazonaws.com', 'codepipeline.amazonaws.com', 'events.amazonaws.com'] } }),
    allow(['logs:CreateLogGroup', 'logs:DeleteLogGroup', 'logs:PutRetentionPolicy', 'logs:DeleteRetentionPolicy', 'logs:TagResource', 'logs:UntagResource', 'logs:ListTagsForResource', 'logs:GetDataProtectionPolicy', 'logs:DeleteDataProtectionPolicy', 'logs:AssociateKmsKey', 'logs:DisassociateKmsKey'], [p.regional('logs', `log-group:/aws/codebuild/${c.pipeline.stackPrefix}*`)]),
    allow(['logs:DescribeLogGroups', 'logs:DescribeIndexPolicies', 'logs:DescribeResourcePolicies'], ['*']),
    ...artifactAccess(c)];
}

export function sourceProjectStatements(input: ProjectDeliveryContract, actor: DeliveryActor): iam.PolicyStatement[] {
  const c = parseDeliveryContract(input);
  if (c.state === 'inactive') return [deny(['*'], ['*'])];
  const statements = [...fences(c), ...(actor === 'cfn-execution' ? providerStatements(c) : callerStatements(c)), allow(repositoryRead, [c.repository.arn])];
  if (actor === 'author') statements.push(allow(['codecommit:GitPush', 'codecommit:PutFile', 'codecommit:DeleteFile', 'codecommit:CreateBranch', 'codecommit:DeleteBranch', 'codecommit:CreatePullRequest', 'codecommit:UpdatePullRequest*', 'codecommit:MergeBranchesBy*', 'codecommit:MergePullRequestBy*'], [c.repository.arn]));
  return statements;
}

/** Maximum for project-generated roles, NOT the protected branch-author role. */
export function projectBoundaryStatements(input: ProjectDeliveryContract, active: boolean): iam.PolicyStatement[] {
  const c = parseDeliveryContract(input);
  if (!active || c.state === 'inactive') return [deny(['*'], ['*'])];
  const p = coordinates(c);
  const statements = [...fences(c),
    // This is a resource-scoped ceiling, not the execution/caller grant. API
    // actions authorize against their own ARN types; no Lambda/user/stackset/
    // shared-resource ARN is admitted. Separate actor policies select APIs.
    allow(['*'], [p.regional('codepipeline', `${c.pipeline.stackPrefix}*`), p.regional('codebuild', `project/${c.pipeline.stackPrefix}*`),
      p.regional('events', `rule/${c.pipeline.stackPrefix}*`), p.regional('logs', `log-group:/aws/codebuild/${c.pipeline.stackPrefix}*`),
      p.role, p.policy, p.bucket, p.stack]),
    // PassRole below separately admits only exact active regional CFN roles.
    // Do not rely on role-tag conditions for iam:PassRole.
    deny(cfnWriteWithRole, [p.stack], { ArnNotLike: { 'cloudformation:RoleArn': `arn:aws:iam::${c.source.accountId}:role/cdk-${p.n.qualifier}-cfn-exec-role-${c.source.accountId}-*` } }),
    allow(['logs:DescribeLogGroups', 'logs:DescribeIndexPolicies', 'logs:DescribeResourcePolicies', 'kms:ListAliases'], ['*']),
    allow(['cloudformation:DescribeStacks'], [p.foundation]),
    allow(['iam:PassRole'], Object.values(c.bootstrap).map((t) => t.cfnExecutionRoleArn), { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } }),
    // Protected toolkit identities carry platform-written revision/type tags.
    // Account+qualifier namespaces AND the current digest/type are required;
    // old regions, stale members, CFN service roles and self-tagged OfP roles
    // cannot enlarge this set. B3 installs these tags before admitting callers.
    allow(['sts:AssumeRole', 'sts:TagSession'], [...new Set([c.source.accountId, ...Object.values(c.members).map((m) => m.accountId)])]
      .map((account) => `arn:aws:iam::${account}:role/cdk-${p.n.qualifier}-*-role-${account}-*`),
    { StringEquals: { 'aws:ResourceTag/org-forge:authorization-revision': deliveryAuthorizationDigest(c), 'aws:ResourceTag/org-forge:toolkit-role': ['deploy', 'file', 'image', 'lookup'] } }),
    allow(['ssm:GetParameter'], [p.regional('ssm', `parameter/cdk-bootstrap/${p.n.qualifier}/version`)]),
    allow(['s3:GetBucket*', 's3:GetEncryptionConfiguration', 's3:ListBucket*'], p.bootstrapBuckets),
    allow(['s3:GetObject*', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'], p.bootstrapBuckets.map((b) => b + '/*')),
    allow(['kms:CreateKey'], ['*'], { StringEquals: p.requestTags }),
    allow(['kms:DescribeKey', 'kms:*KeyPolicy', 'kms:*KeyRotation*', 'kms:EnableKey', 'kms:DisableKey', 'kms:UpdateKeyDescription', 'kms:ScheduleKeyDeletion', 'kms:ListResourceTags',
      'kms:TagResource', 'kms:UntagResource', 'kms:Encrypt', 'kms:Decrypt', 'kms:ReEncrypt*', 'kms:GenerateDataKey*', 'kms:*Alias'], [p.key], { StringEquals: p.resourceTags }),
    allow(['kms:*Alias'], [p.alias]),
    allow(['codecommit:GitPull', 'codecommit:Get*', 'codecommit:BatchGetCommits', 'codecommit:*UploadArchive*'], [c.repository.arn]),
    allow(['ecr:GetAuthorizationToken'], ['*']),
    allow(['ecr:PutImage', 'ecr:InitiateLayerUpload', 'ecr:UploadLayerPart', 'ecr:CompleteLayerUpload', 'ecr:BatchCheckLayerAvailability', 'ecr:DescribeRepositories', 'ecr:DescribeImages', 'ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'],
      [p.regional('ecr', `repository/cdk-${p.n.qualifier}-container-assets-${c.source.accountId}-*`)]),
  ];
  const size = JSON.stringify({ Version: '2012-10-17', Statement: statements.map((s) => s.toStatementJson()) }).length;
  if (size > 6144) throw new Error(`delivery boundary exceeds IAM 6144-character capacity (${size}); reduce source regions/member coordinates before provisioning`);
  return statements;
}

export function memberAuthorTrust(input: { contract: ProjectDeliveryContract; envKey: string; identityCenterEnabled: boolean }): iam.PolicyDocument {
  const c = parseDeliveryContract(input.contract); const member = c.members[input.envKey];
  if (!['beta', 'prod'].includes(input.envKey) || !member?.authorBridgeRoleArn) throw new Error('delivery author bridge exists only for active beta/prod members');
  if (c.state === 'inactive') return new iam.PolicyDocument({ statements: [new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['sts:AssumeRole'], principals: [new iam.AnyPrincipal()] })] });
  const root = new iam.ArnPrincipal(`arn:aws:iam::${member.accountId}:root`);
  return new iam.PolicyDocument({ statements: [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], principals: [root],
    conditions: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole` } } }),
  ...(input.identityCenterEnabled ? [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], principals: [root], conditions: { ArnLike: { 'aws:PrincipalArn': [
    `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_OrganizationAdmin_*`,
    `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_OrganizationAdmin_*`,
  ] } } })] : [])] });
}
