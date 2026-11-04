import { expect, test } from 'vitest';
import {
  ACCESS_STACK,
  APP_REPOS_STACK,
  CENTRAL_STACK,
  buildWave1Targets,
  desiredMemberTargets,
} from '../lib/pipeline/member-targets.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import example from './fixtures/config.js';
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
  expect([ACCESS_STACK, CENTRAL_STACK, APP_REPOS_STACK]).toEqual([
    'OrgForgeAccessStack',
    'CentralDomainStack',
    'AppReposStack',
  ]);
});

test('wave1 covers access and repositories but not external application delivery', () => {
  const wave1 = buildWave1Targets({ config, generated: generated() });
  expect(wave1.filter((t) => !/^OfP[a-f0-9]{12}-(Foundation|AuthorBridge)$/.test(t.stackName)).map((t) => t.stackName)).toEqual([
    'OrgForgeAccessStack',
    'AppReposStack',
  ]);
  expect(wave1.find((t) => t.stackName === 'OrgForgeAccessStack')).toMatchObject({ accountId: '222222222222', region: 'us-west-2' });
  expect(wave1.find((t) => t.stackName.endsWith('-Foundation'))).toMatchObject({ accountId: '333333333333', region: 'us-west-2' });
});

test('beta and prod author bridges are native member targets of their delivery project', () => {
  const targets = desiredMemberTargets({ config, generated: generated() });
  const prefix = deliveryNames('org-forge:111111111111:o-x', 'example').stackPrefix;
  const bridges = targets.filter((t: { purpose: string }) => t.purpose === 'author-bridge');
  expect(bridges.map((t) => `${t.accountId}/${t.stackName}`.replace(prefix, 'OfP<token>-'))).toEqual([
    '666666666666/OfP<token>-AuthorBridge', '777777777777/OfP<token>-AuthorBridge',
  ]);
  for (const bridge of bridges) expect(bridge).toMatchObject({ region: 'us-west-2', projectKey: 'example', updateOwner: 'foundation' });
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
