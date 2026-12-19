import { memberEntryRoleName } from '../imports/contracts.js';
import type { CfnTemplate } from '../inventory/types.js';
import { cloudTrailNames, type CloudTrailTarget } from './names.js';

type PolicyStatement = {
  Sid: string;
  Effect: 'Allow' | 'Deny';
  Principal: '*' | { Service: string };
  Action: string | string[];
  Resource: string | string[];
  Condition?: Record<string, Record<string, string | string[]>>;
};

function archivePolicy(target: CloudTrailTarget, names: ReturnType<typeof cloudTrailNames>) {
  const { partition, orgInfraAccountId, managementAccountId, identityCenterRegion } = target;
  const { bucket, trailArn, deliveryPrefix } = names;
  const bucketArn = `arn:${partition}:s3:::${bucket}`;
  const objects = `${bucketArn}/*`;
  const iamRole = `arn:${partition}:iam::${orgInfraAccountId}:role/`;
  const verifier = `${iamRole}${memberEntryRoleName('foundation')}`;
  const adminRoleBase = identityCenterRegion === undefined ? undefined :
    `${iamRole}aws-reserved/sso.amazonaws.com/${identityCenterRegion === 'us-east-1' ? '' : `${identityCenterRegion}/`}AWSReservedSSO_OrganizationAdmin_`;
  const adminRoles = adminRoleBase === undefined ? [] : [`${adminRoleBase}${'?'.repeat(16)}`];
  const objectReads = ['s3:GetObject*', 's3:ListMultipartUploadParts', 's3:ListObjectAnnotations', 's3:ListObjectVersionAnnotations'];
  const bucketListingsAndExports = [
    's3:ListBucketVersions', 's3:ListBucketMultipartUploads', 's3:PutInventoryConfiguration',
    // S3 Metadata journal and live inventory tables expose object keys outside this bucket policy.
    's3:CreateBucketMetadataTableConfiguration', 's3:UpdateBucketMetadataInventoryTableConfiguration',
  ];

  const cloudTrail = { Service: 'cloudtrail.amazonaws.com' };
  const source = { 'aws:SourceArn': trailArn };
  const writeCondition = { StringEquals: { ...source, 's3:x-amz-acl': 'bucket-owner-full-control' } };
  const denyUnlessAdmin = adminRoles.length ? { ArnNotLike: { 'aws:PrincipalArn': adminRoles } } : undefined;
  const statement: PolicyStatement[] = [
    { Sid: 'AWSCloudTrailAclCheck20150319', Effect: 'Allow', Principal: cloudTrail,
      Action: 's3:GetBucketAcl', Resource: bucketArn, Condition: { StringEquals: source } },
    { Sid: 'AWSCloudTrailWrite20150319', Effect: 'Allow', Principal: cloudTrail,
      Action: 's3:PutObject', Resource: `${bucketArn}/AWSLogs/${managementAccountId}/*`, Condition: writeCondition },
    { Sid: 'AWSCloudTrailOrganizationWrite20150319', Effect: 'Allow', Principal: cloudTrail,
      Action: 's3:PutObject', Resource: `${bucketArn}/${deliveryPrefix}*`, Condition: writeCondition },
    { Sid: 'DenyArchiveObjectReads', Effect: 'Deny', Principal: '*', Action: objectReads, Resource: objects,
      ...(denyUnlessAdmin ? { Condition: denyUnlessAdmin } : {}) },
    { Sid: 'DenyArchiveListingsAndExports', Effect: 'Deny', Principal: '*', Action: bucketListingsAndExports, Resource: bucketArn,
      ...(denyUnlessAdmin ? { Condition: denyUnlessAdmin } : {}) },
    { Sid: 'DenyArchiveListings', Effect: 'Deny', Principal: '*', Action: 's3:ListBucket', Resource: bucketArn,
      Condition: { ArnNotLike: { 'aws:PrincipalArn': [...adminRoles, verifier] } } },
    // A supplied prefix is never a bucket-only provider check.
    { Sid: 'DenyVerifierPrefixedListings', Effect: 'Deny', Principal: '*', Action: 's3:ListBucket', Resource: bucketArn,
      Condition: {
        ArnEquals: { 'aws:PrincipalArn': verifier }, Null: { 's3:prefix': 'false' },
      } },
    // The native bucket provider needs prefixless HeadBucket, using the caller's forwarded credentials.
    { Sid: 'DenyVerifierUnscopedListingUnlessCloudFormation', Effect: 'Deny', Principal: '*', Action: 's3:ListBucket', Resource: bucketArn,
      Condition: {
        ArnEquals: { 'aws:PrincipalArn': verifier }, Null: { 's3:prefix': 'true' },
        StringNotEqualsIfExists: { 'aws:CalledViaLast': 'cloudformation.amazonaws.com' },
      } },
  ];
  if (adminRoleBase !== undefined) {
    // IAM's single-character wildcard can match '/', which must not extend the trusted role path.
    statement.push({ Sid: 'DenyNestedAdminRolePaths', Effect: 'Deny', Principal: '*',
      Action: [...objectReads, 's3:ListBucket', ...bucketListingsAndExports], Resource: [bucketArn, objects],
      Condition: { ArnLike: { 'aws:PrincipalArn': `${adminRoleBase}*/*` } } });
  }
  return { Version: '2012-10-17', Statement: statement };
}

export function renderArchiveTemplate(target: CloudTrailTarget, retentionDays: number): CfnTemplate {
  const names = cloudTrailNames(target);
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0) throw new Error('CloudTrail retentionDays must be a positive integer');
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Resources: {
      AuditBucket: {
        Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
        Properties: {
          BucketName: names.bucket,
          BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
          OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
          PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
          LifecycleConfiguration: { Rules: [{ Id: 'ExpireAuditArchive', Status: 'Enabled', ExpirationInDays: retentionDays }] },
        },
      },
      AuditBucketPolicy: {
        Type: 'AWS::S3::BucketPolicy', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
        Properties: { Bucket: { Ref: 'AuditBucket' }, PolicyDocument: archivePolicy(target, names) },
      },
    },
    Outputs: { BucketName: { Value: { Ref: 'AuditBucket' } } },
  };
}

export function renderTrailTemplate(target: CloudTrailTarget, archiveBucket?: string): CfnTemplate {
  const { bucket, trailName } = cloudTrailNames(target);
  if (archiveBucket !== undefined && archiveBucket !== bucket) throw new Error('CloudTrail archive bucket does not match the bound destination');
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Resources: {
      OrganizationTrail: {
        Type: 'AWS::CloudTrail::Trail',
        Properties: {
          TrailName: trailName,
          S3BucketName: archiveBucket ?? bucket,
          IsLogging: true,
          IsOrganizationTrail: true,
          IsMultiRegionTrail: true,
          IncludeGlobalServiceEvents: true,
          EnableLogFileValidation: true,
          EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'All' }],
        },
      },
    },
    // TrailName is the registry primary identifier; Arn is a separate attribute.
    Outputs: { TrailArn: { Value: { 'Fn::GetAtt': ['OrganizationTrail', 'Arn'] } } },
  };
}
