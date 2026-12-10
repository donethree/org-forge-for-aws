import { expect, test } from 'vitest';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { renderScp } from '../lib/policies/catalog/registry.js';

test.each([
  ['security.protect-config', 'config:StopConfigurationRecorder', 'config:DeliverConfigSnapshot'],
  ['security.protect-guardduty', 'guardduty:DeleteDetector', 'guardduty:GetDetector'],
  ['security.protect-security-hub', 'securityhub:DisableSecurityHub', 'securityhub:GetFindings'],
  ['security.protect-macie', 'macie2:DisableMacie', 'macie2:GetMacieSession'],
  ['security.protect-guardduty-export', 'guardduty:DeletePublishingDestination', 'guardduty:DescribePublishingDestination'],
  ['security.protect-guardduty-threat-inputs', 'guardduty:UpdateThreatIntelSet', 'guardduty:GetThreatIntelSet'],
] as const)('%s denies mutation without blocking the listed operational read or delivery', (id, mutation, unaffected) => {
  const [selection] = scpListSchema('project').parse([id]);
  const actions = renderScp(selection).flatMap((s) => s.Action ?? []);
  expect(actions).toContain(mutation);
  expect(actions).not.toContain(unaffected);
  expect(actions.every((action) => !action.includes('*'))).toBe(true);
});

test('StackSet creation is a separate account-wide deny, not a name-scoped claim', () => {
  const [selection] = scpListSchema('root').parse(['platform.deny-stackset-creation']);
  expect(renderScp(selection)).toEqual([{ Sid: 'DenyStackSetCreation', Effect: 'Deny', Resource: '*', Action: ['cloudformation:CreateStackSet'] }]);
});

test.each([
  ['security.restrict-guardduty-enrollment', ['guardduty:AcceptInvitation', 'guardduty:CreateDetector', 'guardduty:CreateMembers', 'guardduty:InviteMembers', 'guardduty:StartMonitoringMembers']],
  ['security.protect-security-hub-custom-resources', ['securityhub:DeleteActionTarget', 'securityhub:DeleteInsight']],
] as const)('%s limits the deny to its own administration paths', (id, actions) => {
  const [selection] = scpListSchema('project').parse([id]);
  expect(renderScp(selection)).toEqual([{ Sid: expect.any(String), Effect: 'Deny', Resource: '*', Action: actions }]);
});

test('KMS deletion window leaves the documented default alone and only denies smaller windows', () => {
  const [selection] = scpListSchema('root').parse(['storage.require-kms-deletion-window']);
  expect(renderScp(selection)).toEqual([{
    Sid: 'DenyShortKmsDeletionWindow', Effect: 'Deny', Resource: '*', Action: ['kms:ScheduleKeyDeletion'],
    Condition: { NumericLessThan: { 'kms:ScheduleKeyDeletionPendingWindowInDays': '30' } },
  }]);
});

test('EKS Pod Identity tag guard also covers IAM tag-on-create without denying tag removal or session tagging', () => {
  const [selection] = scpListSchema('project').parse(['security.protect-eks-pod-identity-tags']);
  expect(renderScp(selection)).toEqual([{
    Sid: 'DenyEksPodIdentityTagsOnIamIdentities', Effect: 'Deny', Resource: '*',
    Action: ['iam:CreateRole', 'iam:CreateUser', 'iam:TagRole', 'iam:TagUser'],
    Condition: { 'ForAnyValue:StringEqualsIgnoreCase': { 'aws:TagKeys': ['eks-cluster-arn', 'eks-cluster-name',
      'kubernetes-namespace', 'kubernetes-service-account', 'kubernetes-pod-name', 'kubernetes-pod-uid'] } },
  }]);
});
