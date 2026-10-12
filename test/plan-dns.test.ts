import { expect, test } from 'vitest';
import { planDnsDeploys } from '../lib/dns/plan-dns.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import type { GeneratedConfig } from '../lib/config/generate.js';

const config = validateOrganizationConfig(example);

function generated(): GeneratedConfig {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-i', applications: 'ou-a' },
    accountIds: {
      orgInfra: '222222222222',
      source: '333333333333',
      projects: { example: { beta: '666666666666', prod: '777777777777' } },
    },
    identityCenter: { instanceArn: '', identityStoreId: '' },
  };
}

function delegatedConfig() {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.dns = { mode: 'delegated', parentDomain: 'example.com' };
  cfg.projects[0].environments.prod.dns = { mode: 'delegated', parentDomain: 'example.com' };
  return validateOrganizationConfig(cfg);
}

test('plans central roles and sibling children for delegated envs', () => {
  const plan = planDnsDeploys({ config: delegatedConfig(), generated: generated() });
  expect(plan.central).toEqual({
    parentDomains: ['example.com'],
    delegations: [
      { zoneName: 'beta.example.example.com', childAccountId: '666666666666', roleName: 'OrgForgeDelegationBetaExample' },
      { zoneName: 'prod.example.example.com', childAccountId: '777777777777', roleName: 'OrgForgeDelegationProdExample' },
    ],
  });
  expect(plan.children).toEqual([
    { accountId: '666666666666', zoneName: 'beta.example.example.com', parentDomain: 'example.com' },
    { accountId: '777777777777', zoneName: 'prod.example.example.com', parentDomain: 'example.com' },
  ]);
});

test('shared and none modes produce no DNS work', () => {
  const plan = planDnsDeploys({ config, generated: generated() });
  expect(plan.central).toBeNull();
  expect(plan.children).toEqual([]);
});

test('delegated without configured parent fails', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.dns = { mode: 'delegated', parentDomain: 'other.com' };
  expect(() => planDnsDeploys({ config: validateOrganizationConfig(cfg), generated: generated() })).toThrow(/parentDomains|parent/i);
});

test('alias without target warns and skips', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].dns = { topLevelAlias: { record: 'example.example.com', targetEnv: 'prod' } };
  const plan = planDnsDeploys({ config: validateOrganizationConfig(cfg), generated: generated() });
  expect(plan.aliases).toEqual([]);
  expect(plan.warnings.join('\n')).toMatch(/target/i);
});

test('alias with target is emitted', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].dns = { topLevelAlias: { record: 'example.example.com', targetEnv: 'prod', target: 'd123.cloudfront.net' } };
  const plan = planDnsDeploys({ config: validateOrganizationConfig(cfg), generated: generated() });
  expect(plan.aliases).toEqual([{ recordName: 'example.example.com', targetDnsName: 'd123.cloudfront.net' }]);
  expect(plan.warnings).toEqual([]);
  expect(plan.central).not.toBeNull();
  expect(plan.central?.delegations).toEqual([]);
});

test('alias colliding with delegation fails', () => {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.dns = { mode: 'delegated', parentDomain: 'example.com' };
  cfg.projects[0].dns = { topLevelAlias: { record: 'beta.example.example.com', targetEnv: 'prod', target: 'd123.cloudfront.net' } };
  expect(() => planDnsDeploys({ config: validateOrganizationConfig(cfg), generated: generated() })).toThrow(/collid|delegat/i);
});
