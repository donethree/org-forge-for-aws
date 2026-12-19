import { describe, expect, it } from 'vitest';
import { cloudTrailNames, type CloudTrailTarget } from '../lib/cloudtrail/names.js';
import { renderArchiveTemplate, renderTrailTemplate } from '../lib/cloudtrail/templates.js';
import { policyDecision } from './fixtures/authorization.js';

const target: CloudTrailTarget = {
  partition: 'aws', organizationId: 'o-example123', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', identityCenterRegion: 'eu-west-1',
};
const bucket = 'org-forge-cloudtrail-222222222222-us-west-2';
const bucketArn = 'arn:aws:s3:::org-forge-cloudtrail-222222222222-us-west-2';
const deliveryPrefix = 'AWSLogs/o-example123/';
const trailArn = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail';
const admin = 'arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/eu-west-1/AWSReservedSSO_OrganizationAdmin_0123456789abcdef';
const verifier = 'arn:aws:iam::222222222222:role/OrganizationAccountAccessRole';

describe('CloudTrail names and resources', () => {
  it('binds deterministic resource coordinates to the two different accounts and home Region', () => {
    expect(cloudTrailNames(target)).toEqual({
      archiveStack: 'OrgForgeCloudTrailArchiveStack', trailStack: 'OrgForgeCloudTrailStack',
      bucket, trailName: 'OrgForgeOrganizationTrail', trailArn, deliveryPrefix,
    });
    expect(cloudTrailNames({ ...target, partition: 'aws-us-gov', homeRegion: 'us-gov-west-1', identityCenterRegion: undefined }))
      .toMatchObject({
        bucket: 'org-forge-cloudtrail-222222222222-us-gov-west-1',
        trailArn: 'arn:aws-us-gov:cloudtrail:us-gov-west-1:111111111111:trail/OrgForgeOrganizationTrail',
      });
  });

  it('renders only the management-event trail with a distinct Arn output and TrailName', () => {
    const template = renderTrailTemplate(target);
    expect(JSON.parse(JSON.stringify(template))).toEqual(template);
    expect(template.Resources).toEqual({ OrganizationTrail: {
      Type: 'AWS::CloudTrail::Trail',
      Properties: {
        TrailName: 'OrgForgeOrganizationTrail', S3BucketName: bucket, IsLogging: true,
        IsMultiRegionTrail: true, IsOrganizationTrail: true, IncludeGlobalServiceEvents: true,
        EnableLogFileValidation: true, EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'All' }],
      },
    } });
    expect(template.Outputs).toEqual({ TrailArn: { Value: { 'Fn::GetAtt': ['OrganizationTrail', 'Arn'] } } });
  });

  it('renders only a private retained bucket and policy with SSE-S3 and expiration, not transitions', () => {
    const template = renderArchiveTemplate(target, 180);
    expect(JSON.parse(JSON.stringify(template))).toEqual(template);
    expect(Object.keys(template.Resources).sort()).toEqual(['AuditBucket', 'AuditBucketPolicy']);
    expect(template.Resources.AuditBucket).toEqual({
      Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: {
        BucketName: bucket,
        BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
        OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
        PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
        LifecycleConfiguration: { Rules: [{ Id: 'ExpireAuditArchive', Status: 'Enabled', ExpirationInDays: 180 }] },
      },
    });
    expect(template.Resources.AuditBucketPolicy).toMatchObject({
      Type: 'AWS::S3::BucketPolicy', DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: { Bucket: { Ref: 'AuditBucket' } },
    });
    expect(template.Outputs).toEqual({ BucketName: { Value: { Ref: 'AuditBucket' } } });
    expect(renderArchiveTemplate(target, 30).Resources.AuditBucket.Properties?.LifecycleConfiguration)
      .toEqual({ Rules: [{ Id: 'ExpireAuditArchive', Status: 'Enabled', ExpirationInDays: 30 }] });
  });

  it('rejects invalid target coordinates before interpolating any policy or resource names', () => {
    for (const invalid of [
      { partition: 'aws:*' }, { organizationId: 'o-example*' }, { organizationId: 'o-abc' },
      { managementAccountId: '123' }, { orgInfraAccountId: '*22222222222' },
      { orgInfraAccountId: '111111111111' }, { homeRegion: '' }, { homeRegion: 'us-west-2\n' },
      { homeRegion: 'us-invalid-region-which-cannot-fit-a-bucket-1' },
      { identityCenterRegion: '*' }, { identityCenterRegion: '' }, { identityCenterRegion: 'eu-west-1/extra' },
    ]) {
      for (const render of [cloudTrailNames, renderTrailTemplate, (t: CloudTrailTarget) => renderArchiveTemplate(t, 180)]) {
        expect(() => render({ ...target, ...invalid }), JSON.stringify(invalid)).toThrow();
      }
    }
  });

  it('rejects nonpositive and nonintegral retention rather than emitting an invalid expiration', () => {
    for (const days of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => renderArchiveTemplate(target, days), String(days)).toThrow(/retentionDays/);
    }
  });
});

type Statement = { Effect: string; Principal: '*' | { Service: string }; Action: string | string[] };
function archiveStatements(binding: CloudTrailTarget = target): Statement[] {
  const policy = renderArchiveTemplate(binding, 180).Resources.AuditBucketPolicy.Properties?.PolicyDocument;
  expect(policy).toMatchObject({ Version: '2012-10-17', Statement: expect.any(Array) });
  return (policy as { Statement: Statement[] }).Statement;
}

// The repository's IAM subset evaluator does not match principals itself. Filter them first.
function archiveDecision(statements: Statement[], action: string, resource: string, context: Record<string, string | string[]> = {}, service?: string) {
  const matchingPrincipal = statements.filter((s) => s.Principal === '*' || (service !== undefined && s.Principal?.Service === service));
  return policyDecision(matchingPrincipal, action, resource, context);
}

const objectArn = `${bucketArn}/AWSLogs/o-example123/111111111111/CloudTrail/us-west-2/example.json.gz`;
const objectRequests = ['GetObject', 'GetObjectVersion', 'GetObjectTagging', 'GetObjectVersionForReplication', 'ListMultipartUploadParts']
  .map((action) => [`s3:${action}`, objectArn] as const);
const bucketRequests = ['ListBucket', 'ListBucketVersions', 'ListBucketMultipartUploads']
  .map((action) => [`s3:${action}`, bucketArn] as const);

describe('CloudTrail archive access', () => {
  it('denies broad caller IAM on archive content unless the admin role matches the exact binding', () => {
    const statements = archiveStatements();
    for (const [label, arn, expected] of [
      ['bound admin', admin, 'implicit'],
      ['regenerated admin', admin.replace('0123456789abcdef', 'fedcba9876543210'), 'implicit'],
      ['project account admin', admin.replace('222222222222', '333333333333'), 'deny'],
      ['management admin', admin.replace('222222222222', '111111111111'), 'deny'],
      ['same-account operator', admin.replace('OrganizationAdmin', 'PlatformOperator'), 'deny'],
      ['permission-set lookalike', admin.replace('OrganizationAdmin_', 'OrganizationAdmin_Project_'), 'deny'],
      ['wrong region', admin.replace('eu-west-1', 'eu-west-2'), 'deny'],
      ['no region in path', admin.replace('eu-west-1/', ''), 'deny'],
      ['non-reserved path', admin.replace('aws-reserved/', ''), 'deny'],
      ['short suffix', admin.slice(0, -1), 'deny'],
      ['long suffix', `${admin}0`, 'deny'],
      ['suffix glob cannot cross a path boundary', admin.replace('0123456789abcdef', '0/23456789abcdef'), 'deny'],
      ['account root', 'arn:aws:iam::222222222222:root', 'deny'],
      ['no principal ARN', undefined, 'deny'],
    ] as const) {
      for (const [action, resource] of [...objectRequests, ...bucketRequests]) {
        const context: Record<string, string> = arn ? { 'aws:PrincipalArn': arn, 's3:prefix': deliveryPrefix } : { 's3:prefix': deliveryPrefix };
        // An explicit resource Deny wins even when the caller's IAM policy allows the action.
        expect(archiveDecision(statements, action, resource, context), `${label}: ${action}`).toBe(expected);
      }
    }
    expect(archiveDecision(statements, 's3:ListBucket', bucketArn, { 'aws:PrincipalArn': admin })).toBe('implicit');
  });

  it('omits the Identity Center path Region only for a verified us-east-1 binding', () => {
    const statements = archiveStatements({ ...target, identityCenterRegion: 'us-east-1' });
    const eastAdmin = admin.replace('eu-west-1/', '');
    for (const [action, resource] of [...objectRequests, ...bucketRequests]) {
      expect(archiveDecision(statements, action, resource, { 'aws:PrincipalArn': eastAdmin })).toBe('implicit');
      expect(archiveDecision(statements, action, resource, { 'aws:PrincipalArn': admin.replace('eu-west-1/', 'us-east-1/') })).toBe('deny');
    }
  });

  it('fails closed for human archive access with no verified Identity Center binding', () => {
    const statements = archiveStatements({ ...target, identityCenterRegion: undefined });
    for (const [action, resource] of [...objectRequests, ...bucketRequests]) {
      for (const arn of [admin, admin.replace('eu-west-1/', '')]) {
        expect(archiveDecision(statements, action, resource, { 'aws:PrincipalArn': arn, 's3:prefix': deliveryPrefix })).toBe('deny');
      }
    }
  });

  it('denies direct listing by the archive deployer even on the exact delivery prefix', () => {
    for (const binding of [target, { ...target, identityCenterRegion: undefined }]) {
      const statements = archiveStatements(binding);
      const exactList = (arn: string) => ({ 'aws:PrincipalArn': arn, 's3:prefix': deliveryPrefix });
      expect(archiveDecision(statements, 's3:ListBucket', bucketArn, exactList(verifier))).toBe('deny');
      for (const arn of [verifier.replace('222222222222', '333333333333'), `${verifier}Copy`,
        verifier.replace('role/', 'role/nested/'), verifier.replace('OrganizationAccountAccessRole', 'OrgForgeMemberDeployRole')]) {
        expect(archiveDecision(statements, 's3:ListBucket', bucketArn, exactList(arn)), arn).toBe('deny');
      }
      for (const prefix of [undefined, '', 'AWSLogs/', 'AWSLogs/o-example123', 'AWSLogs/o-example123/*',
        'AWSLogs/o-example123/111111111111/', 'AWSLogs/111111111111/', 'AWSLogs/o-different/']) {
        const context = { 'aws:PrincipalArn': verifier, ...(prefix === undefined ? {} : { 's3:prefix': prefix }) };
        expect(archiveDecision(statements, 's3:ListBucket', bucketArn, context), String(prefix)).toBe('deny');
      }
      for (const [action, resource] of [...objectRequests, ...bucketRequests.slice(1)]) {
        expect(archiveDecision(statements, action, resource, exactList(verifier)), action).toBe('deny');
      }
    }
  });

  it('exempts a prefix-absent provider ListBucket check only when CloudFormation is last in the verifier call chain', () => {
    const cfn = 'cloudformation.amazonaws.com';
    const other = 'lambda.amazonaws.com';
    const forwarded = { 'aws:CalledViaLast': cfn };
    for (const binding of [target, { ...target, identityCenterRegion: undefined }]) {
      const statements = archiveStatements(binding);
      const list = (arn: string, context: Record<string, string | string[]> = {}) =>
        archiveDecision(statements, 's3:ListBucket', bucketArn, { 'aws:PrincipalArn': arn, ...context });

      expect(list(verifier, forwarded)).toBe('implicit');
      expect(list(verifier)).toBe('deny');
      expect(list(verifier, { 'aws:CalledViaLast': other })).toBe('deny');
      expect(list(verifier, { 'aws:CalledViaFirst': cfn, 'aws:CalledVia': [cfn, other], 'aws:CalledViaLast': other })).toBe('deny');
      expect(list(verifier, { 'aws:CalledVia': [cfn] })).toBe('deny');
      expect(list(verifier.replace('222222222222', '333333333333'), forwarded)).toBe('deny');
      expect(list(`${verifier}Copy`, forwarded)).toBe('deny');
      expect(list(admin, forwarded)).toBe(binding.identityCenterRegion ? 'implicit' : 'deny');

      expect(list(verifier, { ...forwarded, 's3:prefix': deliveryPrefix })).toBe('deny');
      for (const wrongPrefix of ['', 'AWSLogs/', 'AWSLogs/o-example123', 'AWSLogs/111111111111/', `${deliveryPrefix}child/`]) {
        expect(list(verifier, { ...forwarded, 's3:prefix': wrongPrefix }), wrongPrefix).toBe('deny');
      }
      for (const [action, resource] of [...objectRequests, ...bucketRequests.slice(1)]) {
        expect(archiveDecision(statements, action, resource, { 'aws:PrincipalArn': verifier, ...forwarded }), action).toBe('deny');
      }
    }
  });

  it.each([
    ['s3:ListObjectAnnotations', objectArn],
    ['s3:ListObjectVersionAnnotations', objectArn],
    ['s3:PutInventoryConfiguration', bucketArn],
    ['s3:CreateBucketMetadataTableConfiguration', bucketArn],
    ['s3:UpdateBucketMetadataInventoryTableConfiguration', bucketArn],
  ])('blocks %s for non-admins, even via CloudFormation', (action, resource) => {
    const nonAdmin = admin.replace('OrganizationAdmin', 'PlatformOperator');
    const nestedAdminLookalike = admin.replace('0123456789abcdef', '0/23456789abcdef');
    for (const binding of [target, { ...target, identityCenterRegion: undefined }]) {
      const statements = archiveStatements(binding);
      for (const calledViaLast of [undefined, 'cloudformation.amazonaws.com', 'lambda.amazonaws.com']) {
        for (const [principal, expected] of [
          [verifier, 'deny'], [nonAdmin, 'deny'], [nestedAdminLookalike, 'deny'], [undefined, 'deny'],
          [admin, binding.identityCenterRegion ? 'implicit' : 'deny'],
        ] as const) {
          const context: Record<string, string> = {};
          if (principal !== undefined) context['aws:PrincipalArn'] = principal;
          if (calledViaLast !== undefined) context['aws:CalledViaLast'] = calledViaLast;
          expect(archiveDecision(statements, action, resource, context), `${principal} via ${calledViaLast}`).toBe(expected);
        }
      }
    }
  });

  it('allows only CloudTrail ACL checks and both documented writes from the exact management trail', () => {
    const cloudTrail = 'cloudtrail.amazonaws.com';
    const source = { 'aws:SourceArn': trailArn };
    const write = { ...source, 's3:x-amz-acl': 'bucket-owner-full-control' };
    const managementObject = `${bucketArn}/AWSLogs/111111111111/CloudTrail/us-west-2/example.json.gz`;
    for (const binding of [target, { ...target, identityCenterRegion: undefined }]) {
      const statements = archiveStatements(binding);
      // No bucket policy grants to an IAM principal, including the admin or verifier.
      const grants = statements.filter((s) => s.Effect === 'Allow');
      expect(grants.map((s) => s.Principal)).toEqual(Array.from({ length: 3 }, () => ({ Service: cloudTrail })));
      expect(grants.flatMap((s) => s.Action).sort()).toEqual(['s3:GetBucketAcl', 's3:PutObject', 's3:PutObject']);
      expect(archiveDecision(statements, 's3:GetBucketAcl', bucketArn, source, cloudTrail)).toBe('allow');
      for (const resource of [objectArn, managementObject]) {
        expect(archiveDecision(statements, 's3:PutObject', resource, write, cloudTrail)).toBe('allow');
        expect(archiveDecision(statements, 's3:PutObject', resource, source, cloudTrail)).toBe('implicit');
        expect(archiveDecision(statements, 's3:PutObject', resource, { ...write, 's3:x-amz-acl': 'private' }, cloudTrail)).toBe('implicit');
        expect(archiveDecision(statements, 's3:PutObject', resource, write, 'other.amazonaws.com')).toBe('implicit');
      }
      for (const otherSource of [undefined, trailArn.replace('111111111111', '222222222222'),
        trailArn.replace('us-west-2', 'us-east-1'), `${trailArn}Copy`]) {
        const context: Record<string, string> = otherSource ? { 'aws:SourceArn': otherSource } : {};
        expect(archiveDecision(statements, 's3:GetBucketAcl', bucketArn, context, cloudTrail)).toBe('implicit');
        for (const resource of [objectArn, managementObject]) {
          expect(archiveDecision(statements, 's3:PutObject', resource, { ...context, 's3:x-amz-acl': 'bucket-owner-full-control' }, cloudTrail))
            .toBe('implicit');
        }
      }
      for (const key of ['unrelated.json', 'AWSLogs/222222222222/log.json', 'AWSLogs/o-example1234/log.json',
        'AWSLogs/o-example123', 'AWSLogs/1111111111111/log.json']) {
        expect(archiveDecision(statements, 's3:PutObject', `${bucketArn}/${key}`, write, cloudTrail), key).toBe('implicit');
      }
      expect(archiveDecision(statements, 's3:GetObject', objectArn, source, cloudTrail)).toBe('deny');
      expect(archiveDecision(statements, 's3:ListBucket', bucketArn, source, cloudTrail)).toBe('deny');
    }
  });
});
