import { expect, test } from 'vitest';
import {
  ACCESS_STACK,
  APP_REPOS_STACK,
  CENTRAL_STACK,
  IMAGES_STACK,
  buildChildrenTargets,
  buildWave1Targets,
  childZoneStackName,
  projectPipelineStackName,
} from '../lib/pipeline/member-targets.js';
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
      dns: '444444444444',
      images: '555555555555',
      projects: { example: { beta: '666666666666', prod: '777777777777' } },
    },
    identityCenter: { instanceArn: 'arn:sso', identityStoreId: 'd-x' },
  };
}

function delegatedConfig() {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.projects[0].environments.beta.dns = { mode: 'delegated', parentDomain: 'example.com' };
  return validateOrganizationConfig(cfg);
}

test('stack names are deterministic', () => {
  expect(childZoneStackName('beta', 'payments')).toBe('OrgForgeChildZoneBetaPayments');
  expect(projectPipelineStackName('my-app')).toBe('OrgForgeProjectPipelineMyApp');
  expect([ACCESS_STACK, CENTRAL_STACK, APP_REPOS_STACK, IMAGES_STACK]).toEqual([
    'OrgForgeAccessStack',
    'CentralDomainStack',
    'AppReposStack',
    'ImagesStack',
  ]);
});

test('wave1 covers access, central, repos, images, pipelines in order', () => {
  const wave1 = buildWave1Targets({ config: delegatedConfig(), generated: generated() });
  expect(wave1.map((t) => t.stackName)).toEqual([
    'OrgForgeAccessStack',
    'CentralDomainStack',
    'AppReposStack',
    'ImagesStack',
    'OrgForgeProjectPipelineExample',
  ]);
  expect(wave1[0]).toMatchObject({ accountId: '222222222222', region: 'us-west-2' });
  expect(wave1[1]).toMatchObject({ accountId: '444444444444' });
});

test('wave1 skips central without delegated envs', () => {
  const wave1 = buildWave1Targets({ config, generated: generated() });
  expect(wave1.map((t) => t.stackName)).not.toContain('CentralDomainStack');
});

test('children carry parent zone ID and role ARN context', () => {
  const children = buildChildrenTargets(
    { config: delegatedConfig(), generated: generated() },
    { ParentZoneExampleComId: 'ZPARENT' },
  );
  expect(children).toHaveLength(1);
  expect(children[0]).toMatchObject({
    accountId: '666666666666',
    stackName: 'OrgForgeChildZoneBetaExample',
  });
  expect(children[0].context).toEqual({
    'OrgForgeChildZoneBetaExample.parentZoneId': 'ZPARENT',
    'OrgForgeChildZoneBetaExample.delegationRoleArn': 'arn:aws:iam::444444444444:role/OrgForgeDelegationBetaExample',
  });
});

test('children fail without central outputs', () => {
  expect(() => buildChildrenTargets({ config: delegatedConfig(), generated: generated() }, {})).toThrow(/ParentZone/i);
});
