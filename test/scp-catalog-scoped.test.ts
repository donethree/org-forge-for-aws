import { expect, test } from 'vitest';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { renderScp } from '../lib/policies/catalog/registry.js';

const selection = { id: 'storage.protect-s3-deletion', bucketNames: ['payments-archive'] };
const render = (value: unknown) => renderScp(scpListSchema('root').parse([value])[0]);

test('S3 protection denies deletion separately for the exact bucket and its objects', () => {
  expect(render(selection)).toEqual([
    { Sid: 'DenyProtectedS3BucketDeletion', Effect: 'Deny', Resource: ['arn:aws:s3:::payments-archive'],
      Action: ['s3:DeleteBucket', 's3:DeleteBucketPolicy'] },
    { Sid: 'DenyProtectedS3ObjectDeletion', Effect: 'Deny', Resource: ['arn:aws:s3:::payments-archive/*'],
      Action: ['s3:DeleteObject', 's3:DeleteObjectTagging', 's3:DeleteObjectVersion', 's3:DeleteObjectVersionTagging'] },
  ]);
});

test('scoped protection can exclude only explicit IAM role ARNs, not role patterns or sessions', () => {
  const role = 'arn:aws:iam::111111111111:role/recovery/archive-admin';
  expect(render({ ...selection, mutationPrincipalArns: [role] }).map((s) => s.Condition)).toEqual([
    { ArnNotEquals: { 'aws:PrincipalArn': [role] } }, { ArnNotEquals: { 'aws:PrincipalArn': [role] } },
  ]);
  for (const arn of ['arn:aws:iam::111111111111:role/*', 'arn:aws:sts::111111111111:assumed-role/archive/recovery',
    'arn:aws-us-gov:iam::111111111111:role/archive', 'arn:aws:iam::111111111111:user/archive']) {
    expect(scpListSchema('project').safeParse([{ ...selection, mutationPrincipalArns: [arn] }]).success).toBe(false);
  }
});

test.each([[], ['pay*'], ['bad/bucket'], ['payments-archive', 'payments-archive']].map((names) => ({ names })))('rejects an ambiguous or empty protected bucket list (%#)', ({ names }) => {
  expect(scpListSchema('project').safeParse([{ ...selection, bucketNames: names }]).success).toBe(false);
});

test('CloudTrail and KMS protections match exact typed resources, not all account resources', () => {
  const trail = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/audit';
  const key = 'arn:aws:kms:us-west-2:111111111111:key/12345678-abcd-1234-abcd-123456781234';
  expect(render({ id: 'security.protect-cloudtrail', trailArns: [trail] })).toEqual([{
    Sid: 'DenyProtectedCloudTrailMutation', Effect: 'Deny', Resource: [trail],
    Action: ['cloudtrail:DeleteTrail', 'cloudtrail:PutEventSelectors', 'cloudtrail:StopLogging', 'cloudtrail:UpdateTrail'],
  }]);
  expect(render({ id: 'storage.protect-kms-key-deletion', keyArns: [key] })).toEqual([{
    Sid: 'DenyProtectedKmsKeyDeletion', Effect: 'Deny', Resource: [key],
    Action: ['kms:DeleteImportedKeyMaterial', 'kms:ScheduleKeyDeletion'],
  }]);
  expect(scpListSchema('root').safeParse([{ id: 'storage.protect-kms-key-deletion', keyArns: [trail] }]).success).toBe(false);
  expect(scpListSchema('root').safeParse([{ id: 'security.protect-cloudtrail', trailArns: [trail + '*'] }]).success).toBe(false);
});

test('CloudTrail name reservation denies creation on the selected trail but not logging changes', () => {
  const trail = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/audit';
  expect(render({ id: 'security.restrict-cloudtrail-creation', trailArns: [trail] })).toEqual([{
    Sid: 'DenyProtectedCloudTrailCreation', Effect: 'Deny', Resource: [trail], Action: ['cloudtrail:CreateTrail'],
  }]);
});

test.each(['a', 'audit--logs', 'audit._logs', '-audit', '192.168.5.4', 'a'.repeat(129)])('CloudTrail protection rejects the invalid trail name %s', (name) => {
  const trailArns = [`arn:aws:cloudtrail:us-west-2:111111111111:trail/${name}`];
  for (const id of ['security.restrict-cloudtrail-creation', 'security.protect-cloudtrail']) {
    expect(scpListSchema('root').safeParse([{ id, trailArns }]).success).toBe(false);
  }
});

test('alarm and log group protections keep their resource types and log stream targets separate', () => {
  const group = 'arn:aws:logs:us-west-2:111111111111:log-group:/audit/logs';
  expect(render({ id: 'security.protect-cloudwatch-logs', logGroupArns: [group] })).toEqual([
    { Sid: 'DenyProtectedLogGroupChanges', Effect: 'Deny', Resource: [group],
      Action: ['logs:DeleteLogGroup', 'logs:DeleteRetentionPolicy', 'logs:PutRetentionPolicy'] },
    { Sid: 'DenyProtectedLogStreamDeletion', Effect: 'Deny', Resource: [`${group}:log-stream:*`], Action: ['logs:DeleteLogStream'] },
  ]);
});

test('a managed policy protection never puts attachment actions on a policy resource', () => {
  const arn = 'arn:aws:iam::111111111111:policy/protected/permissions';
  expect(render({ id: 'platform.protect-iam-managed-policies', policyArns: [arn] })).toEqual([{
    Sid: 'DenyProtectedIamPolicyMutation', Effect: 'Deny', Resource: [arn],
    Action: ['iam:CreatePolicyVersion', 'iam:DeletePolicy', 'iam:DeletePolicyVersion', 'iam:SetDefaultPolicyVersion'],
  }]);
});

test('protected role admission governs assumption separately from role mutation', () => {
  const role = 'arn:aws:iam::111111111111:role/protected/worker';
  expect(render({ id: 'identity.restrict-role-assumption', roleArns: [role] })).toEqual([{
    Sid: 'DenyProtectedRoleAssumption', Effect: 'Deny', Resource: [role], Action: ['sts:AssumeRole'],
  }]);
});

test('named stack creation reserves a stack name without relying on an already existing stack ID', () => {
  expect(render({ id: 'platform.restrict-cloudformation-stack-creation', stackNames: ['Audit'] })).toEqual([{
    Sid: 'DenyReservedStackNameCreation', Effect: 'Deny', Resource: ['arn:aws:cloudformation:*:*:stack/Audit/*'],
    Action: ['cloudformation:CreateChangeSet', 'cloudformation:CreateStack'],
  }]);
  expect(scpListSchema('root').safeParse([{ id: 'platform.restrict-cloudformation-stack-creation', stackNames: ['Audit*'] }]).success).toBe(false);
});

test('CloudWatch alarm names permit literal punctuation but reject IAM wildcards and variables', () => {
  const alarm = 'arn:aws:cloudwatch:us-west-2:111111111111:alarm:Connection Errors (alarm at 40%)';
  const input = { id: 'security.protect-cloudwatch-alarms', alarmArns: [alarm] };
  expect(render(input)[0].Resource).toEqual([alarm]);
  for (const suffix of ['*', '?', '${aws:username}']) {
    expect(scpListSchema('root').safeParse([{ ...input, alarmArns: [alarm + suffix] }]).success).toBe(false);
  }
});
