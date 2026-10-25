import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { CentralDomainStack, parentZoneOutputKey } from '../lib/dns/central-domain-stack.js';

function synth(props: Record<string, unknown>) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new CentralDomainStack(app, 'D', {
    parentDomains: ['example.com'],
    env: { account: '555555555555', region: 'us-west-2' },
    ...props,
  } as never);
  return Template.fromStack(stack);
}

test('bare parent zones retained with ID outputs', () => {
  const t = synth({});
  const zones = Object.values(t.findResources('AWS::Route53::HostedZone')) as any[];
  expect(zones).toHaveLength(1);
  expect(zones[0].DeletionPolicy).toBe('Retain');
  expect(zones[0].Properties.Name).toBe('example.com.');
  t.hasOutput(parentZoneOutputKey('example.com'), {});
});

test('no roles, policies, or records', () => {
  const t = synth({ parentDomains: ['example.com', 'example.net'] });
  expect(Object.keys(t.findResources('AWS::IAM::Role'))).toHaveLength(0);
  expect(Object.keys(t.findResources('AWS::IAM::Policy'))).toHaveLength(0);
  expect(Object.keys(t.findResources('AWS::Route53::RecordSet'))).toHaveLength(0);
  expect(Object.values(t.findResources('AWS::Route53::HostedZone'))).toHaveLength(2);
  t.hasOutput(parentZoneOutputKey('example.com'), {});
  t.hasOutput(parentZoneOutputKey('example.net'), {});
});

test('delegation capability removed', () => {
  const t = synth({
    delegations: [{ zoneName: 'beta.payments.example.com', childAccountId: '666666666666', roleName: 'X' }],
    aliases: [{ recordName: 'example.example.com', targetDnsName: 'd123.cloudfront.net' }],
  });
  expect(Object.keys(t.findResources('AWS::IAM::Role'))).toHaveLength(0);
  expect(Object.keys(t.findResources('AWS::Route53::RecordSet'))).toHaveLength(0);
});
