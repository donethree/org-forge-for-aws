import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new CentralDomainStack(app, 'D', {
    parentDomains: ['example.com'],
    env: { account: '555555555555', region: 'us-west-2' },
    ...props,
  } as never);
  return Template.fromStack(stack);
}

const betaDelegation = { zoneName: 'beta.payments.example.com', childAccountId: '666666666666', roleName: 'BetaPaymentsDelegationRole' };

test('parent zone retained and delegation scoped to exact FQDN', () => {
  const t = synth({ delegations: [betaDelegation] });
  const zones = Object.values(t.findResources('AWS::Route53::HostedZone')) as any[];
  expect(zones).toHaveLength(1);
  expect(zones[0].DeletionPolicy).toBe('Retain');
  expect(zones[0].Properties.Name).toBe('example.com.');

  const roles = t.findResources('AWS::IAM::Role');
  const delegation = Object.values(roles).find((r) => (r as any).Properties.RoleName === 'BetaPaymentsDelegationRole') as any;
  expect(delegation).toBeTruthy();
  const trust = JSON.stringify(delegation.Properties.AssumeRolePolicyDocument);
  expect(trust).toContain('666666666666');
  expect(trust).not.toContain('777777777777');

  const delegationPolicies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
  const scoped = delegationPolicies.find((p) => JSON.stringify(p.Properties.PolicyDocument).includes('beta.payments.example.com'));
  expect(scoped).toBeTruthy();
  const scopedText = JSON.stringify(scoped.Properties.PolicyDocument);
  expect(scopedText).not.toContain('prod.payments.example.com');
});

test('no delegations without opt-in', () => {
  const t = synth({ delegations: [] });
  expect(Object.keys(t.findResources('AWS::IAM::Role'))).toHaveLength(0);
  expect(Object.keys(t.findResources('AWS::Route53::HostedZone'))).toHaveLength(1);
});

test('role ARNs exported per delegation', () => {
  const t = synth({ delegations: [betaDelegation] });
  t.hasOutput('BetaPaymentsDelegationRoleArn', {});
});

test('parent zone IDs exported per domain', () => {
  const t = synth({ delegations: [betaDelegation] });
  t.hasOutput('ParentZoneExampleComId', {});
});

test('central creates retained alias records', () => {
  const t = synth({ delegations: [], aliases: [{ recordName: 'example.example.com', targetDnsName: 'd123.cloudfront.net' }] });
  const records = Object.values(t.findResources('AWS::Route53::RecordSet')) as any[];
  const alias = records.find((r) => JSON.stringify(r.Properties).includes('d123.cloudfront.net'));
  expect(alias).toBeTruthy();
  expect(alias.Properties.Type).toBe('CNAME');
  expect(alias.DeletionPolicy).toBe('Retain');
});

test('apex alias fails closed', () => {
  expect(() =>
    synth({ delegations: [], aliases: [{ recordName: 'example.com', targetDnsName: 'd123.cloudfront.net' }] }),
  ).toThrow(/apex/i);
});

test('delegation trusts exact child role when given', () => {
  const legacyTemplate = synth({ delegations: [betaDelegation] });
  const roles = legacyTemplate.findResources('AWS::IAM::Role');
  const legacy = Object.values(roles).find((r) => (r as any).Properties.RoleName === 'BetaPaymentsDelegationRole') as any;
  expect(legacy).toBeTruthy();
  expect(JSON.stringify(legacy.Properties.AssumeRolePolicyDocument)).toContain('666666666666');

  const exact = synth({
    delegations: [betaDelegation],
    childRoleArns: { 'beta.payments.example.com': 'arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole' },
  });
  const exactRoles = exact.findResources('AWS::IAM::Role');
  const narrowed = Object.values(exactRoles).find((r) => (r as any).Properties.RoleName === 'BetaPaymentsDelegationRole') as any;
  const trust = JSON.stringify(narrowed.Properties.AssumeRolePolicyDocument);
  expect(trust).toContain('arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole');
  expect(trust).not.toContain('666666666666:root');
});
