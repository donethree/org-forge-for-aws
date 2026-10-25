import { expect, test } from 'vitest';
import {
  ACCESS_STACK,
  APP_REPOS_STACK,
  CENTRAL_STACK,
  IMAGES_STACK,
  buildWave1Targets,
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

function flaggedConfig(dns: unknown) {
  const cfg = JSON.parse(JSON.stringify(example));
  cfg.dns = dns;
  return validateOrganizationConfig(cfg);
}

test('stack names are deterministic', () => {
  expect(projectPipelineStackName('my-app')).toBe('OrgForgeProjectPipelineMyApp5f2f0abb253d');
  expect([ACCESS_STACK, CENTRAL_STACK, APP_REPOS_STACK, IMAGES_STACK]).toEqual([
    'OrgForgeAccessStack',
    'CentralDomainStack',
    'AppReposStack',
    'ImagesStack',
  ]);
});

test('wave1 covers access, repos, images, pipelines in order', () => {
  const wave1 = buildWave1Targets({ config, generated: generated() });
  expect(wave1.map((t) => t.stackName)).toEqual([
    'OrgForgeAccessStack',
    'AppReposStack',
    'ImagesStack',
    projectPipelineStackName('example'),
  ]);
  expect(wave1[0]).toMatchObject({ accountId: '222222222222', region: 'us-west-2' });
});

test('wave1 skips central by default', () => {
  const wave1 = buildWave1Targets({ config, generated: generated() });
  expect(wave1.map((t) => t.stackName)).not.toContain('CentralDomainStack');
});

test('wave1 includes central only when flagged', () => {
  const cfg = flaggedConfig({ parentDomains: ['example.com'], createHostedZone: true });
  const wave1 = buildWave1Targets({ config: cfg, generated: generated() });
  expect(wave1.map((t) => t.stackName)).toContain('CentralDomainStack');
  expect(wave1.find((t) => t.stackName === 'CentralDomainStack')).toMatchObject({ accountId: '444444444444' });
});

test('flag with empty parents includes no central', () => {
  const cfg = flaggedConfig({ parentDomains: [], createHostedZone: true });
  expect(buildWave1Targets({ config: cfg, generated: generated() }).map((t) => t.stackName)).not.toContain(
    'CentralDomainStack',
  );
});

test('flag with dns foundation disabled includes no central', () => {
  const raw = JSON.parse(JSON.stringify(example));
  raw.dns = { parentDomains: ['example.com'], createHostedZone: true };
  raw.foundation.dns.enabled = false;
  const cfg = validateOrganizationConfig(raw);
  expect(buildWave1Targets({ config: cfg, generated: generated() }).map((t) => t.stackName)).not.toContain(
    'CentralDomainStack',
  );
});

test('flag with no dns account includes no central', () => {
  const cfg = flaggedConfig({ parentDomains: ['example.com'], createHostedZone: true });
  const gen = generated();
  gen.accountIds.dns = '';
  expect(buildWave1Targets({ config: cfg, generated: gen }).map((t) => t.stackName)).not.toContain(
    'CentralDomainStack',
  );
});
