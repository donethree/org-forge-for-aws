import { App, CfnOutput, CfnResource } from 'aws-cdk-lib';
import { CfnHostedZone } from 'aws-cdk-lib/aws-route53';
import { expect, test } from 'vitest';
import { CentralDomainStack, parentZoneOutputKey } from '../lib/dns/central-domain-stack.js';

test('bare parent zone construction retains zones and exposes outputs without roles or records', () => {
  const stack = new CentralDomainStack(new App({ autoSynth: false }), 'DNS', { parentDomains: ['example.com', 'example.net'], env: { account: '555555555555', region: 'us-west-2' } });
  const zones = stack.node.findAll().filter((n): n is CfnHostedZone => n instanceof CfnHostedZone);
  expect(zones.map((z) => z.name)).toEqual(['example.com.', 'example.net.']);
  expect(zones.every((z) => z.cfnOptions.deletionPolicy === 'Retain')).toBe(true);
  for (const domain of ['example.com', 'example.net']) expect(stack.node.findAll().some((n) => n instanceof CfnOutput && n.node.id === parentZoneOutputKey(domain))).toBe(true);
  expect(stack.node.findAll().filter((n) => n instanceof CfnResource).map((n) => (n as CfnResource).cfnResourceType)).not.toEqual(expect.arrayContaining(['AWS::IAM::Role', 'AWS::Route53::RecordSet']));
});
