import { expect, test } from 'vitest';
import { listScps, renderScp } from '../lib/policies/catalog/registry.js';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { GPU_INSTANCES_SCP, S3_ENCRYPTION_SCP } from '../lib/policies/scp-content.js';

test('the legacy names preserve their exact policy behavior', () => {
  expect(renderScp('deny-gpu-instances')).toEqual(GPU_INSTANCES_SCP.Statement);
  expect(renderScp('deny-unencrypted-s3-uploads')).toEqual(S3_ENCRYPTION_SCP.Statement);
});

test('the IAM user restriction only denies creation', () => {
  expect(renderScp('identity.deny-iam-user-create')).toEqual([{ Sid: 'DenyIamUserCreation', Effect: 'Deny', Action: ['iam:CreateUser'], Resource: '*' }]);
});

test('Region opt-in restricts state changes, not Region reads or endpoint requests', () => {
  const [selection] = scpListSchema('root').parse(['organization.restrict-region-opt-in']);
  expect(renderScp(selection)).toEqual([{
    Sid: 'DenyRegionOptInChanges', Effect: 'Deny', Resource: '*',
    Action: ['account:DisableRegion', 'account:EnableRegion'],
  }]);
});

test('the IAM credential deny covers issuance and administrator resets without blocking cleanup', () => {
  const [selection] = scpListSchema('project').parse(['identity.deny-long-lived-credentials']);
  expect(renderScp(selection)).toEqual([{
    Sid: 'DenyLongLivedCredentialIssuance', Effect: 'Deny', Resource: '*',
    Action: ['iam:CreateAccessKey', 'iam:CreateLoginProfile', 'iam:CreateServiceSpecificCredential',
      'iam:ResetServiceSpecificCredential', 'iam:UpdateLoginProfile', 'iam:UploadSSHPublicKey', 'iam:UploadSigningCertificate'],
  }]);
});

test('the Region rule excludes only the reviewed global namespaces and never grants an administrator bypass', () => {
  // General Reference: IAM, CloudFront, Route 53 (not Resolver) and Organizations each use global endpoints.
  expect(renderScp({ id: 'region.restrict-requested-regions', allowedRegions: ['us-west-2'] })).toEqual([{
    Sid: 'DenyRequestsOutsideAllowedRegions', Effect: 'Deny', Resource: '*',
    NotAction: ['cloudfront:*', 'iam:*', 'organizations:*', 'route53:*'],
    Condition: { StringNotEquals: { 'aws:RequestedRegion': ['us-west-2'] } },
  }]);
  expect(listScps().map(({ id }) => id)).toContain('region.restrict-requested-regions');
});
