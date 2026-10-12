import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ProjectChildZoneStack } from '../lib/dns/project-child-zone-stack.js';
test('child zone with retained delegation record', () => {  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new ProjectChildZoneStack(app, 'Z', {
    zoneName: 'beta.payments.example.com',
    parentHostedZoneId: 'ZPARENT',
    delegationRoleArn: 'arn:aws:iam::555555555555:role/BetaPaymentsDelegationRole',
    env: { account: '666666666666', region: 'us-west-2' },
  });
  const t = Template.fromStack(stack);
  const zones = Object.values(t.findResources('AWS::Route53::HostedZone')) as any[];
  expect(zones).toHaveLength(1);
  expect(zones[0].Properties.Name).toBe('beta.payments.example.com.');
  expect(zones[0].DeletionPolicy).toBe('Retain');

  const customs = Object.values(t.findResources('Custom::CrossAccountZoneDelegation')) as any[];
  expect(customs.length).toBeGreaterThan(0);
  const customText = JSON.stringify(customs);
  expect(customText).toContain('ZPARENT');
  expect(customText).toContain('arn:aws:iam::555555555555:role/BetaPaymentsDelegationRole');
  expect(customText).not.toContain('prod.payments.example.com');
  expect(customs.some((c) => c.DeletionPolicy === 'Retain')).toBe(true);
});

test('missing parent wiring fails closed at synth', () => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  expect(
    () =>
      new ProjectChildZoneStack(app, 'Z', {
        zoneName: 'beta.payments.example.com',
        parentHostedZoneId: '',
        delegationRoleArn: '',
        env: { account: '666666666666', region: 'us-west-2' },
      }),
  ).toThrow(/parentHostedZoneId|delegationRoleArn/i);
});
