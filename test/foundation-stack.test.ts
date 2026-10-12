import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeFoundationStack } from '../lib/management/org-forge-foundation-stack.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig, type OrganizationConfig } from '../lib/config/schema.js';

function synth(config: OrganizationConfig) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeFoundationStack(app, 'OrgForgeFoundationStack', {
    config,
    infrastructureOuId: 'ou-infra',
  });
  return Template.fromStack(stack);
}

test('creates serialized retained foundation accounts with outputs', () => {
  const t = synth(validateOrganizationConfig(example));
  t.resourceCountIs('AWS::Organizations::Account', 2);
  const accounts = t.findResources('AWS::Organizations::Account');
  const byName = Object.fromEntries(Object.entries(accounts).map(([id, r]) => [(r as any).Properties.AccountName, id]));
  expect(byName['dns']).toBeTruthy();
  expect(byName['images']).toBeTruthy();
  for (const r of Object.values(accounts)) {
    expect((r as any).DeletionPolicy).toBe('Retain');
    expect((r as any).Properties.ParentIds).toEqual(['ou-infra']);
    expect((r as any).Properties.Email).toContain('@example.com');
  }
  expect((accounts[byName['images']] as any).DependsOn).toContain(byName['dns']);
  t.hasOutput('DnsAccountId', {});
  t.hasOutput('ImagesAccountId', {});
});

test('disabled foundation account creates nothing', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.foundation.dns.enabled = false;
  const t = synth(validateOrganizationConfig(cfg));
  t.resourceCountIs('AWS::Organizations::Account', 1);
  const json = t.toJSON() as any;
  expect(json.Outputs['DnsAccountId']).toBeUndefined();
  expect(json.Outputs['ImagesAccountId']).toBeTruthy();
});
