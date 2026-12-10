import { z } from 'zod';
import type { DenyStatement } from './registry.js';

const aws = 'https://docs.aws.amazon.com/service-authorization/latest/reference/';
const account = '[0-9]{12}';
const region = '[a-z]{2}(?:-[a-z0-9]+)+-[0-9]+';
const regionalArn = (service: string, resource: string) => new RegExp(`^arn:aws:${service}:${region}:${account}:${resource}$`);
const globalArn = (service: string, resource: string) => new RegExp(`^arn:aws:${service}::${account}:${resource}$`);
const iamPath = '(?:[A-Za-z0-9+=,.@_-]+/)*[A-Za-z0-9+=,.@_-]+';
const roleArn = globalArn('iam', `role/${iamPath}`);
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const cloudTrailArn = regionalArn('cloudtrail', 'trail/(?!.*[._-]{2})(?![0-9]+(?:\\.[0-9]+){3}$)[A-Za-z0-9][A-Za-z0-9_.-]{1,126}[A-Za-z0-9]');
const kmsKey = regionalArn('kms', `key/(?:${uuid}|mrk-[0-9a-f]{32})`);
const lambdaFunction = regionalArn('lambda', 'function:[A-Za-z0-9_-]+');

function uniqueList(item: z.ZodString) {
  return z.array(item).min(1).refine((values) => new Set(values).size === values.length, 'duplicate scoped SCP value');
}

const exactRole = z.string().regex(roleArn, 'use an exact commercial AWS IAM role ARN');
const principalExceptions = uniqueList(exactRole).optional();
const deny = (sid: string, actions: readonly string[], resource: string | readonly string[], condition?: DenyStatement['Condition']): DenyStatement => ({
  Sid: sid, Effect: 'Deny', Action: actions, Resource: resource, ...(condition ? { Condition: condition } : {}),
});

function scoped<const Id extends string, const Field extends string>(id: Id, field: Field, pattern: RegExp, awsPage: string,
  coverage: string, limitations: string, statements: (targets: string[]) => readonly DenyStatement[]) {
  const targets = uniqueList(z.string().regex(pattern, `use an exact ${field} value in the commercial AWS partition`));
  const schema = z.strictObject({ id: z.literal(id), ...{ [field]: targets } as Record<Field, typeof targets>, mutationPrincipalArns: principalExceptions });
  return {
    id, schema,
    description: { parameters: [field, 'mutationPrincipalArns'], coverage, limitations,
      prerequisites: 'Protect only intended resources. Any mutation exceptions must be exact IAM role ARNs.', references: [`${aws}${awsPage}.html`] },
    render(input: unknown): readonly DenyStatement[] {
      const options = schema.parse(input) as Record<Field, string[]> & { mutationPrincipalArns?: string[] };
      const excludedRoles = options.mutationPrincipalArns;
      return statements([...options[field]].sort()).map((statement) => excludedRoles?.length ? {
        ...statement,
        Condition: { ...statement.Condition, ArnNotEquals: { ...statement.Condition?.ArnNotEquals, 'aws:PrincipalArn': [...excludedRoles].sort() } },
      } : statement);
    },
  };
}

const lambdaArns = (arns: string[]) => arns.flatMap((arn) => [arn, `${arn}:*`]);

export const scopedControls = [
  scoped('storage.protect-s3-deletion', 'bucketNames', /^(?!.*\.\.)(?!\d+\.\d+\.\d+\.\d+$)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'list_amazons3',
    'Deny direct deletion of the named buckets, bucket policies, objects, versions, and object tags.',
    'Not immutability; does not stop overwrites, existing lifecycle rules, or calls outside the resource path.', (names) => [
    deny('DenyProtectedS3BucketDeletion', ['s3:DeleteBucket', 's3:DeleteBucketPolicy'], names.map((name) => `arn:aws:s3:::${name}`)),
    deny('DenyProtectedS3ObjectDeletion', ['s3:DeleteObject', 's3:DeleteObjectTagging', 's3:DeleteObjectVersion', 's3:DeleteObjectVersionTagging'], names.map((name) => `arn:aws:s3:::${name}/*`)),
  ]),
  scoped('security.protect-cloudtrail', 'trailArns', cloudTrailArn, 'list_awscloudtrail',
    'Deny deleting, stopping, updating, or changing event selectors for the selected trails.',
    'Does not enable logging or protect CloudTrail Lake or the delivery bucket or key.', (arns) => [
    deny('DenyProtectedCloudTrailMutation', ['cloudtrail:DeleteTrail', 'cloudtrail:PutEventSelectors', 'cloudtrail:StopLogging', 'cloudtrail:UpdateTrail'], arns),
  ]),
  scoped('security.restrict-cloudtrail-creation', 'trailArns', cloudTrailArn, 'list_awscloudtrail',
    'Reserve the selected trail names in their specified accounts and Regions by denying CreateTrail.',
    'Does not protect existing trails or block creating trails with other names.', (arns) => [
    deny('DenyProtectedCloudTrailCreation', ['cloudtrail:CreateTrail'], arns),
  ]),
  scoped('storage.protect-kms-key-deletion', 'keyArns', kmsKey, 'list_awskeymanagementservice',
    'Deny scheduling key deletion and deleting imported key material on the selected KMS keys.',
    'Not alias, key policy, key store or disable-key protection.', (arns) => [
    deny('DenyProtectedKmsKeyDeletion', ['kms:DeleteImportedKeyMaterial', 'kms:ScheduleKeyDeletion'], arns),
  ]),
  scoped('storage.protect-kms-alias-deletion', 'aliasArns', regionalArn('kms', 'alias/[A-Za-z0-9_/-]+'), 'list_awskeymanagementservice',
    'Deny deleting the named KMS aliases.', 'Does not deny alias reassignment or change the key itself.', (arns) => [
    deny('DenyProtectedKmsAliasDeletion', ['kms:DeleteAlias'], arns),
  ]),
  scoped('platform.protect-iam-roles', 'roleArns', roleArn, 'list_awsidentityandaccessmanagementiam',
    'Deny creating, deleting, tagging, and modifying named IAM roles, their trust, policies and permissions boundaries.',
    'Does not restrict reading or assuming the role or editing the documents of attached managed policies.', (arns) => [
    deny('DenyProtectedIamRoleMutation', ['iam:AttachRolePolicy', 'iam:CreateRole', 'iam:DeleteRole', 'iam:DeleteRolePermissionsBoundary',
      'iam:DeleteRolePolicy', 'iam:DetachRolePolicy', 'iam:PutRolePermissionsBoundary', 'iam:PutRolePolicy', 'iam:TagRole', 'iam:UntagRole',
      'iam:UpdateAssumeRolePolicy', 'iam:UpdateRole', 'iam:UpdateRoleDescription'], arns),
  ]),
  scoped('identity.restrict-role-assumption', 'roleArns', roleArn, 'list_sts',
    'Deny STS AssumeRole for the selected IAM roles.',
    'Does not revoke existing sessions, modify trust policies, or govern callers outside the SCP scope.', (arns) => [
    deny('DenyProtectedRoleAssumption', ['sts:AssumeRole'], arns),
  ]),
  scoped('platform.protect-iam-managed-policies', 'policyArns', globalArn('iam', `policy/${iamPath}`), 'list_awsidentityandaccessmanagementiam',
    'Deny deleting selected customer-managed IAM policies and changing their versions.',
    'Does not deny attaching or detaching a policy.', (arns) => [
    deny('DenyProtectedIamPolicyMutation', ['iam:CreatePolicyVersion', 'iam:DeletePolicy', 'iam:DeletePolicyVersion', 'iam:SetDefaultPolicyVersion'], arns),
  ]),
  scoped('platform.restrict-iam-policy-attachment', 'policyArns', globalArn('iam', `policy/${iamPath}`), 'list_awsidentityandaccessmanagementiam',
    'Deny attaching selected customer-managed IAM policies to roles, users and groups.',
    'Does not remove existing attachments or protect policy documents.', (arns) => [
    deny('DenyProtectedIamPolicyAttachment', ['iam:AttachGroupPolicy', 'iam:AttachRolePolicy', 'iam:AttachUserPolicy'], '*', { ArnEquals: { 'iam:PolicyARN': arns } }),
  ]),
  scoped('platform.protect-cloudformation-stacks', 'stackArns', regionalArn('cloudformation', `stack/[A-Za-z][A-Za-z0-9-]*/${uuid}`), 'list_awscloudformation',
    'Deny changing, deleting, or running change sets for the selected CloudFormation stacks.',
    'Uses existing stack IDs, not future stacks with the same name. Does not prevent direct changes to stack-owned resources.', (arns) => [
    deny('DenyProtectedStackMutation', ['cloudformation:CreateChangeSet', 'cloudformation:DeleteChangeSet', 'cloudformation:DeleteStack',
      'cloudformation:ExecuteChangeSet', 'cloudformation:SetStackPolicy', 'cloudformation:UpdateStack', 'cloudformation:UpdateTerminationProtection'], arns),
  ]),
  scoped('platform.restrict-cloudformation-stack-creation', 'stackNames', /^[A-Za-z][A-Za-z0-9-]{0,127}$/, 'list_awscloudformation',
    'Reserve CloudFormation stack names by denying CreateStack and CreateChangeSet for those names.',
    'Matches names in all governed accounts and Regions. Also denies creating change sets for existing stacks with the same names.', (names) => [
    deny('DenyReservedStackNameCreation', ['cloudformation:CreateChangeSet', 'cloudformation:CreateStack'], names.map((name) => `arn:aws:cloudformation:*:*:stack/${name}/*`)),
  ]),
  scoped('platform.protect-cloudformation-stacksets', 'stackSetArns', regionalArn('cloudformation', `stackset/[A-Za-z][A-Za-z0-9-]*:${uuid}`), 'list_awscloudformation',
    'Deny changing or deleting the selected StackSets or creating, updating, or deleting their instances.',
    'Uses existing StackSet IDs. Does not protect member stacks from direct operations.', (arns) => [
    deny('DenyProtectedStackSetMutation', ['cloudformation:CreateStackInstances', 'cloudformation:DeleteStackInstances', 'cloudformation:DeleteStackSet',
      'cloudformation:StopStackSetOperation', 'cloudformation:UpdateStackInstances', 'cloudformation:UpdateStackSet'], arns),
  ]),
  scoped('platform.protect-route53-zones', 'hostedZoneIds', /^Z[A-Z0-9]+$/, 'list_amazonroute53',
    'Deny hosted-zone, DNSSEC key, association authorization and record-set protection deletions for selected zones.',
    'Does not protect record data; record deletes are a separate selection.', (ids) => [
    deny('DenyProtectedHostedZoneDeletion', ['route53:DeleteHostedZone', 'route53:DeleteKeySigningKey', 'route53:DeleteResourceRecordSetProtections',
      'route53:DeleteVPCAssociationAuthorization'], ids.map((id) => `arn:aws:route53:::hostedzone/${id}`)),
  ]),
  scoped('platform.deny-route53-record-deletion', 'hostedZoneIds', /^Z[A-Z0-9]+$/, 'list_amazonroute53',
    'Deny change batches with DELETE operations in the selected hosted zones.',
    'Denies the whole mixed batch; does not stop UPSERT from replacing records.', (ids) => [
    deny('DenyProtectedHostedZoneRecordDeletion', ['route53:ChangeResourceRecordSets'], ids.map((id) => `arn:aws:route53:::hostedzone/${id}`),
      { 'ForAnyValue:StringEquals': { 'route53:ChangeResourceRecordSetsActions': 'DELETE' } }),
  ]),
  scoped('platform.protect-sns-topics', 'topicArns', regionalArn('sns', '[A-Za-z0-9_-]+(?:\\.fifo)?'), 'list_amazonsns',
    'Deny changes to permissions and attributes, creation, and deletion for the selected SNS topics.',
    'Can deny idempotent create calls; does not freeze subscription settings or publishing.', (arns) => [
    deny('DenyProtectedSnsTopicMutation', ['sns:AddPermission', 'sns:CreateTopic', 'sns:DeleteTopic', 'sns:RemovePermission', 'sns:SetTopicAttributes'], arns),
  ]),
  scoped('platform.protect-lambda-functions', 'functionArns', lambdaFunction, 'list_awslambda',
    'Deny creating, deleting, or changing code, configuration, permissions and concurrency for selected named Lambda functions.',
    'Includes qualified variants of the named functions. Does not deny invocation or cover all related resources.', (arns) => [
    deny('DenyProtectedLambdaFunctionMutation', ['lambda:AddPermission', 'lambda:CreateFunction', 'lambda:DeleteFunction', 'lambda:DeleteFunctionConcurrency',
      'lambda:PutFunctionConcurrency', 'lambda:RemovePermission', 'lambda:UpdateFunctionCode', 'lambda:UpdateFunctionConfiguration'], lambdaArns(arns)),
  ]),
  scoped('platform.deny-lambda-event-source-creation', 'functionArns', lambdaFunction, 'list_awslambda',
    'Deny creating event-source mappings targeting the selected functions.',
    'Existing event-source mapping IDs are protected separately; does not disable existing events.', (arns) => [
    deny('DenyProtectedLambdaMappingCreation', ['lambda:CreateEventSourceMapping'], '*', { ArnLike: { 'lambda:FunctionArn': lambdaArns(arns) } }),
  ]),
  scoped('platform.protect-lambda-event-source-mappings', 'mappingArns', regionalArn('lambda', `event-source-mapping:${uuid}`), 'list_awslambda',
    'Deny deleting and updating selected Lambda event-source mappings.', 'Does not deny function invocation, source operations, or new mappings.', (arns) => [
    deny('DenyProtectedLambdaMappingMutation', ['lambda:DeleteEventSourceMapping', 'lambda:UpdateEventSourceMapping'], arns),
  ]),
  scoped('platform.protect-cloudhsm-clusters', 'clusterArns', regionalArn('cloudhsm', 'cluster/cluster-[a-z0-9]+'), 'list_awscloudhsm',
    'Deny deleting selected CloudHSM clusters.', 'Does not protect backups or prevent removal of individual HSMs.', (arns) => [
    deny('DenyProtectedCloudHsmClusterDeletion', ['cloudhsm:DeleteCluster'], arns),
  ]),
  scoped('platform.protect-cloudhsm-backups', 'backupArns', regionalArn('cloudhsm', 'backup/backup-[a-z0-9]+'), 'list_awscloudhsm',
    'Deny deleting selected CloudHSM backups and their resource policies.', 'Does not stop scheduled retention expiry.', (arns) => [
    deny('DenyProtectedCloudHsmBackupDeletion', ['cloudhsm:DeleteBackup', 'cloudhsm:DeleteResourcePolicy'], arns),
  ]),
  scoped('security.protect-access-analyzer', 'analyzerArns', regionalArn('access-analyzer', 'analyzer/[A-Za-z0-9_.-]+'), 'list_awsiamaccessanalyzer',
    'Deny deleting selected analyzers, applying archive rules, changing those rules, and updating findings.',
    'Also prevents ordinary finding disposition; does not provision analyzers or stop other services from accepting public access.', (arns) => [
    deny('DenyProtectedAnalyzerMutation', ['access-analyzer:ApplyArchiveRule', 'access-analyzer:DeleteAnalyzer', 'access-analyzer:UpdateFindings'], arns),
    deny('DenyProtectedAnalyzerRuleMutation', ['access-analyzer:CreateArchiveRule', 'access-analyzer:DeleteArchiveRule', 'access-analyzer:UpdateArchiveRule'], arns.map((arn) => `${arn}/archive-rule/*`)),
  ]),
  scoped('security.protect-cloudwatch-alarms', 'alarmArns', regionalArn('cloudwatch', 'alarm:(?!.*\\$\\{)[^*?\\x00-\\x1f\\x7f]{1,255}'), 'list_amazoncloudwatch',
    'Deny deleting selected alarms, disabling their actions, writing metric alarms, or setting alarm state.',
    'Does not deny PutCompositeAlarm or govern all notification actions.', (arns) => [
    deny('DenyProtectedAlarmMutation', ['cloudwatch:DeleteAlarms', 'cloudwatch:DisableAlarmActions', 'cloudwatch:PutMetricAlarm', 'cloudwatch:SetAlarmState'], arns),
  ]),
  scoped('security.protect-cloudwatch-dashboards', 'dashboardArns', globalArn('cloudwatch', 'dashboard/[A-Za-z0-9_-]+'), 'list_amazoncloudwatch',
    'Deny deleting and replacing selected CloudWatch dashboards.', 'Does not prevent metrics or logs from changing.', (arns) => [
    deny('DenyProtectedDashboardMutation', ['cloudwatch:DeleteDashboards', 'cloudwatch:PutDashboard'], arns),
  ]),
  scoped('security.protect-cloudwatch-logs', 'logGroupArns', regionalArn('logs', 'log-group:[A-Za-z0-9._/#-]+'), 'list_amazoncloudwatchlogs',
    'Deny removing selected log groups or streams and changing retention on those groups.',
    'Does not stop expiry under already configured retention.', (arns) => [
    deny('DenyProtectedLogGroupChanges', ['logs:DeleteLogGroup', 'logs:DeleteRetentionPolicy', 'logs:PutRetentionPolicy'], arns),
    deny('DenyProtectedLogStreamDeletion', ['logs:DeleteLogStream'], arns.map((arn) => `${arn}:log-stream:*`)),
  ]),
  scoped('security.require-eks-encryption-keys', 'approvedKeyArns', kmsKey, 'list_amazonelastickubernetesservice',
    'Require explicit approved KMS key ARNs on EKS CreateCluster and reject other keys on AssociateEncryptionConfig.',
    'Does not inspect or change existing clusters; an ARN does not prove key ownership or key policy.', (arns) => [
    deny('DenyEksCreateWithoutEncryptionKey', ['eks:CreateCluster'], '*', { Null: { 'eks:encryptionConfigProviderKeyArns': 'true' } }),
    deny('DenyEksCreateWithUnapprovedKey', ['eks:CreateCluster'], '*', { 'ForAnyValue:ArnNotEquals': { 'eks:encryptionConfigProviderKeyArns': arns } }),
    deny('DenyEksAssociateUnapprovedKey', ['eks:AssociateEncryptionConfig'], 'arn:aws:eks:*:*:cluster/*',
      { 'ForAnyValue:ArnNotEquals': { 'eks:encryptionConfigProviderKeyArns': arns } }),
  ]),
] as const;

export type ScopedScpId = typeof scopedControls[number]['id'];
export const scopedScpIds = scopedControls.map(({ id }) => id);
