import { expect, test } from 'vitest';
import { managementPermissionStatements } from '../lib/bootstrap/deployment-permissions.js';
import { policyDecision } from './fixtures/authorization.js';

const accountId = '111111111111';
const policy = managementPermissionStatements({ partition: 'aws', accountId, region: 'us-west-2' }).map(s => s.toStatementJson());
const trailArn = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail';

test('management deployment and verification are confined to the exact trail wherever IAM supports it', () => {
  for (const action of ['CreateTrail', 'UpdateTrail', 'StartLogging', 'PutEventSelectors', 'GetTrail', 'GetTrailStatus',
    'GetEventSelectors', 'GetEventConfiguration', 'GetInsightSelectors', 'AddTags', 'RemoveTags', 'ListTags']) {
    expect(policyDecision(policy, `cloudtrail:${action}`, trailArn), action).toBe('allow');
    for (const other of ['*', `${trailArn}Other`, trailArn.replace('us-west-2', 'us-east-1'), trailArn.replace(accountId, '222222222222')]) {
      expect(policyDecision(policy, `cloudtrail:${action}`, other), `${action} ${other}`).toBe('implicit');
    }
  }
  for (const action of ['GetEventConfiguration', 'GetInsightSelectors']) {
    expect(policyDecision(policy, `cloudtrail:${action}`, `arn:aws:cloudtrail:us-west-2:${accountId}:eventdatastore/other`)).toBe('implicit');
  }
  expect(policyDecision(policy, 'cloudtrail:DescribeTrails', '*')).toBe('allow');
  for (const action of ['ListTrails', 'StopLogging', 'DeleteTrail', 'PutEventConfiguration', 'PutInsightSelectors', 'CreateEventDataStore']) {
    for (const resource of [trailArn, '*']) expect(policyDecision(policy, `cloudtrail:${action}`, resource)).toBe('implicit');
  }
  for (const action of ['ListBucket', 'GetObject', 'PutObject']) {
    expect(policyDecision(policy, `s3:${action}`, 'arn:aws:s3:::org-forge-cloudtrail-222222222222-us-west-2')).toBe('implicit');
  }
});

test('CloudTrail prerequisites can read metadata only for the two exact management service-linked roles', () => {
  const root = `arn:aws:iam::${accountId}:role/aws-service-role`;
  for (const arn of [`${root}/organizations.amazonaws.com/AWSServiceRoleForOrganizations`,
    `${root}/cloudtrail.amazonaws.com/AWSServiceRoleForCloudTrail`]) {
    expect(policyDecision(policy, 'iam:GetRole', arn)).toBe('allow');
    for (const other of [arn.replace(accountId, '222222222222'), `${arn}Other`, arn.replace('/aws-service-role/', '/')]) {
      expect(policyDecision(policy, 'iam:GetRole', other)).toBe('implicit');
    }
    for (const action of ['UpdateRole', 'DeleteRole', 'GetRolePolicy', 'PassRole']) {
      expect(policyDecision(policy, `iam:${action}`, arn)).toBe('implicit');
    }
  }
  expect(policyDecision(policy, 'iam:GetRole', `${root}/config.amazonaws.com/AWSServiceRoleForConfig`)).toBe('implicit');
  expect(policyDecision(policy, 'iam:GetRole', '*')).toBe('implicit');
  expect(policyDecision(policy, 'iam:CreateServiceLinkedRole', `${root}/organizations.amazonaws.com/AWSServiceRoleForOrganizations`,
    { 'iam:AWSServiceName': 'organizations.amazonaws.com' })).toBe('implicit');
});

test('trusted access and service-linked role creation are CloudTrail only', () => {
  const cloudTrail = 'cloudtrail.amazonaws.com';
  const access = 'organizations:EnableAWSServiceAccess';
  const slr = 'arn:aws:iam::111111111111:role/aws-service-role/cloudtrail.amazonaws.com/AWSServiceRoleForCloudTrail';
  expect(policyDecision(policy, 'organizations:ListAWSServiceAccessForOrganization', '*')).toBe('allow');
  expect(policyDecision(policy, access, '*', { 'organizations:ServicePrincipal': cloudTrail })).toBe('allow');
  expect(policyDecision(policy, 'iam:CreateServiceLinkedRole', slr, { 'iam:AWSServiceName': cloudTrail })).toBe('allow');
  for (const service of [undefined, 'config.amazonaws.com']) {
    expect(policyDecision(policy, access, '*', service ? { 'organizations:ServicePrincipal': service } : {})).toBe('implicit');
    expect(policyDecision(policy, 'iam:CreateServiceLinkedRole', slr, service ? { 'iam:AWSServiceName': service } : {})).toBe('implicit');
  }
  expect(policyDecision(policy, 'iam:CreateServiceLinkedRole', slr.replace(accountId, '222222222222'), { 'iam:AWSServiceName': cloudTrail })).toBe('implicit');
  for (const action of ['organizations:DisableAWSServiceAccess', 'organizations:RegisterDelegatedAdministrator', 'iam:DeleteServiceLinkedRole']) {
    expect(policyDecision(policy, action, '*', { 'organizations:ServicePrincipal': cloudTrail })).toBe('implicit');
  }
});
