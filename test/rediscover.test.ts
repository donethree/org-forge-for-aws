import { expect, test } from 'vitest';
import { rediscoverGenerated } from '../lib/pipeline/rediscover.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import type { GeneratedConfig } from '../lib/config/generate.js';

const config = validateOrganizationConfig(example);

function previous(): GeneratedConfig {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-old-infra', applications: 'ou-old-apps' },
    accountIds: { orgInfra: '222222222222', source: '333333333333' },
    identityCenter: { instanceArn: 'arn:old', identityStoreId: 'd-old' },
  };
}

const BOOTSTRAP_OUTPUTS = {
  OrgInfraAccountId: '222222222222',
  SourceAccountId: '333333333333',
  InfrastructureOuId: 'ou-new-infra',
  ApplicationsOuId: 'ou-new-apps',
};

const FOUNDATION_OUTPUTS = { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' };

function projectOutputs() {
  return { BetaAccountId: '666666666666', ProdAccountId: '777777777777' };
}

function baseInput(): {
  config: typeof config;
  previous: GeneratedConfig;
  topologyOutputs: Record<string, Record<string, string>>;
  organizationId: string;
  rootId: string;
  homeRegion: string;
} {
  return {
    config,
    previous: previous(),
    topologyOutputs: {
      OrgForgeBootstrapStack: BOOTSTRAP_OUTPUTS,
      OrgForgeFoundationStack: FOUNDATION_OUTPUTS,
      OrgForgeProjectExampleStackd22fb40b7faf: projectOutputs(),
    },
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2' as string,
  };
}

test('merges foundation and project outputs into generated', () => {
  const g = rediscoverGenerated(baseInput());
  expect(g.ouIds).toEqual({ infrastructure: 'ou-new-infra', applications: 'ou-new-apps' });
  expect(g.accountIds.dns).toBe('444444444444');
  expect(g.accountIds.images).toBe('555555555555');
  expect(g.accountIds.projects).toEqual({ example: { beta: '666666666666', prod: '777777777777' } });
  expect(g.accountIds.orgInfra).toBe('222222222222');
});

test('missing output fails closed', () => {
  const input = baseInput();
  input.topologyOutputs = { ...input.topologyOutputs, OrgForgeFoundationStack: { DnsAccountId: '444444444444' } };
  expect(() => rediscoverGenerated(input)).toThrow(/incomplete/i);
});

test('preserves identity block without new instances', () => {
  expect(rediscoverGenerated(baseInput()).identityCenter).toEqual({ instanceArn: 'arn:old', identityStoreId: 'd-old' });
});

test('adopts discovered instance when provided', () => {
  const g = rediscoverGenerated({ ...baseInput(), instances: [{ instanceArn: 'arn:new', identityStoreId: 'd-new' }] });
  expect(g.identityCenter).toEqual({ instanceArn: 'arn:new', identityStoreId: 'd-new' });
});

test('ou ids come from bootstrap exports', () => {
  expect(rediscoverGenerated(baseInput()).ouIds.infrastructure).toBe('ou-new-infra');
});

test('falls back to previous bootstrap values when undeployed stacks omit them', () => {
  const input = baseInput();
  input.topologyOutputs = {
    OrgForgeFoundationStack: FOUNDATION_OUTPUTS,
    OrgForgeProjectExampleStackd22fb40b7faf: projectOutputs(),
  };
  const g = rediscoverGenerated(input);
  expect(g.ouIds).toEqual({ infrastructure: 'ou-old-infra', applications: 'ou-old-apps' });
  expect(g.accountIds.orgInfra).toBe('222222222222');
  expect(g.accountIds.dns).toBe('444444444444');
});

test('throws when neither outputs nor previous have bootstrap values', () => {
  const input = baseInput();
  input.topologyOutputs = { OrgForgeFoundationStack: FOUNDATION_OUTPUTS };
  input.previous = { ...previous(), ouIds: { infrastructure: '', applications: '' }, accountIds: { orgInfra: '', source: '' }, identityCenter: { instanceArn: '', identityStoreId: '' } };
  expect(() => rediscoverGenerated(input)).toThrow(/incomplete/i);
});
