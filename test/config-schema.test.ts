import { expect, test } from 'vitest';
import { assertStableKeys, toStableProjects, validateOrganizationConfig } from '../lib/config/schema.js';
import example from './fixtures/config.js';
import starter from '../config/organization.config.example.js';

function betaProdConfig(overrides: Record<string, unknown> = {}) {
  return {
    organizationName: 'example-org',
    homeRegion: 'us-west-2',
    accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
    foundation: {
      orgInfra: { accountName: 'org-infra' },
      dns: { accountName: 'dns', enabled: true },
    },
    identity: structuredClone(example.identity),
    dns: { parentDomains: ['example.com'] },
    security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] },
    audit: { cloudTrail: { enabled: false } },
    billing: { alertEmails: ['aws-billing@example.com'] },
    projects: [
      {
        key: 'payments',
        templateVersion: '1.0',
        scps: [],
        environments: {
          beta: { accountName: 'payments-beta', enabled: true, email: 'aws+payments-beta@example.com' },
          prod: { accountName: 'payments-prod', enabled: true, email: 'aws+payments-prod@example.com' },
        },
      },
    ],
    ...overrides,
  };
}

test('delegatedAdminAccount must be the org-infra account', () => {
  const bad = betaProdConfig({ identity: {
    enabled: true,
    identitySource: 'identity-center-directory',
    groups: ['OrgAdmins'],
    permissionSets: { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } },
    delegatedAdminAccount: 'probe-account',
  } });
  expect(() => validateOrganizationConfig(bad)).toThrow(/delegatedAdminAccount/);
});

test('valid example passes', () => {
  expect(() => validateOrganizationConfig(example)).not.toThrow();
});

function environmentOnlyConfig() {
  const config: any = betaProdConfig();
  config.identity = structuredClone(starter.identity);
  config.identity.permissions = { diagnostics: { enabled: true } };
  config.projects[0].pipelineDiagnostics = { pipelines: [{ name: 'payments', stackName: 'PaymentsPipeline', account: { environment: 'beta' } }] };
  return config;
}

test('accepts a 1.0 project with explicit environment diagnostics and no repository', () => {
  expect(validateOrganizationConfig(environmentOnlyConfig()).projects[0]).not.toHaveProperty('repository');
});

test.each([
  ['foundation source', (c: any) => { c.foundation.source = { accountName: 'source' }; }],
  ['old version', (c: any) => { c.projects[0].templateVersion = '0.1'; }],
  ['repository false', (c: any) => { c.projects[0].repository = false; }],
  ['repository name', (c: any) => { c.projects[0].repository = 'payments'; }],
  ['delivery', (c: any) => { c.projects[0].delivery = { enabled: false }; }],
  ['source diagnostics', (c: any) => { c.projects[0].pipelineDiagnostics.pipelines[0].account = 'source'; }],
  ['implicit diagnostics account', (c: any) => { delete c.projects[0].pipelineDiagnostics.pipelines[0].account; }],
  ['disabled diagnostics environment', (c: any) => { c.projects[0].environments.beta.enabled = false; }],
])('rejects %s independently', (_, mutate) => {
  const config = environmentOnlyConfig();
  mutate(config);
  expect(() => validateOrganizationConfig(config)).toThrow();
});

test.each([true, false])('rejects legacy identity names with enabled=%s', (enabled) => {
  for (const name of ['Developers', 'CodeCommitDeveloper', 'SandboxDeveloper', 'EnvironmentReadOnly']) {
    const config = environmentOnlyConfig();
    config.identity.enabled = enabled;
    if (name === 'Developers') config.identity.groups.push(name);
    else config.identity.permissionSets[name] = { sessionHours: 8, policies: [] };
    expect(() => validateOrganizationConfig(config)).toThrow();
  }
});

test.each([undefined, 0.1, '2.0'])('each project requires a supported string templateVersion, not %j', (templateVersion) => {
  const config = betaProdConfig();
  config.projects[0] = { ...config.projects[0], templateVersion } as typeof config.projects[number];
  expect(() => validateOrganizationConfig(config)).toThrow(/templateVersion/);
});

test('project templateVersion 1.0 is preserved through config validation', () => {
  const config = betaProdConfig();
  expect(validateOrganizationConfig(config).projects[0].templateVersion).toBe('1.0');
});

test('starter identity has exactly the platform grants', () => {
  expect(validateOrganizationConfig(starter).identity.groups).toEqual(['OrgAdmins', 'ReleaseApprovers']);
  expect(Object.keys(validateOrganizationConfig(starter).identity.permissionSets).sort()).toEqual(['OrganizationAdmin', 'PlatformOperator', 'ReleaseApprover']);
  const partial = structuredClone(validateOrganizationConfig(example));
  delete partial.identity.permissionSets.PlatformOperator;
  expect(() => validateOrganizationConfig(partial)).toThrow(/permission sets/i);
});

test('duplicate project keys fail', () => {
  const cfg = betaProdConfig() as { projects: unknown[] };
  cfg.projects = [...cfg.projects, (cfg.projects[0] as Record<string, unknown>)];
  expect(() => validateOrganizationConfig(cfg)).toThrow(/duplicate project key/i);
});

test('duplicate emails fail', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.prod.email = 'aws+payments-beta@example.com';
  expect(() => validateOrganizationConfig(cfg)).toThrow(/duplicate email/i);
});

test('legacy delegated mode fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.beta.dns = { mode: 'delegated' };
  expect(() => validateOrganizationConfig(cfg)).toThrow(/dns/i);
});

test('removed platform pipeline stages are rejected even when approval is requested', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].pipeline = { requireProductionApproval: true };
  expect(() => validateOrganizationConfig(cfg)).toThrow(/pipeline/i);
});

test('unknown fields rejected', () => {
  const cfg = { ...betaProdConfig(), somedayFeature: true };
  expect(() => validateOrganizationConfig(cfg)).toThrow();
});

test('plus-address email passes only as literal', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.beta.email = 'aws+payments-beta@example.com';
  expect(() => validateOrganizationConfig(cfg)).not.toThrow();
});

test('key rename detected', () => {
  expect(() => assertStableKeys([{ key: 'a', envs: [] }], [{ key: 'b', envs: [] }])).toThrow(/migration/i);
});

test('account rename detected', () => {
  expect(() =>
    assertStableKeys(
      [{ key: 'a', envs: [{ env: 'beta', accountName: 'a-beta' }] }],
      [{ key: 'a', envs: [{ env: 'beta', accountName: 'a-beta2' }] }],
    ),
  ).toThrow(/migration/i);
});

test('foundation-project email collision fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.beta.email = 'aws+org-infra@example.com';
  expect(() => validateOrganizationConfig(cfg)).toThrow(/duplicate email/i);
});

test('invalid foundation accountName fails via derived email', () => {
  const cfg = betaProdConfig() as any;
  cfg.foundation.orgInfra.accountName = 'Bad Name!';
  expect(() => validateOrganizationConfig(cfg)).toThrow(/email/i);
});

test('separator-heavy project keys are rejected rather than normalized into another identity', () => {
  const cfg = betaProdConfig() as any;
  const proj = (key: string, email: string, accountName: string) => ({
    key, templateVersion: '1.0', scps: [],
    environments: { beta: { accountName, enabled: true, email } },
  });
  cfg.projects = [
    ...cfg.projects,
    proj('my-app', 'aws+my-app-beta@example.com', 'my-app-beta'),
    proj('my--app', 'aws+my-app-beta2@example.com', 'my--app-beta'),
  ];
  expect(() => validateOrganizationConfig(cfg)).toThrow(/slug/i);
});

test('organizationName must be a lowercase slug', () => {
  expect(() => validateOrganizationConfig(betaProdConfig({ organizationName: 'Org@Name' }))).toThrow(/organizationName/);
  expect(() => validateOrganizationConfig(betaProdConfig({ organizationName: '9lead' }))).toThrow(/organizationName/);
  expect(() => validateOrganizationConfig(betaProdConfig({ organizationName: 'ab' }))).not.toThrow();
  expect(() => validateOrganizationConfig(betaProdConfig({ organizationName: 'three-layer-org' }))).not.toThrow();
});

test('toStableProjects flattens beta/prod/sandbox names', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.sandbox = [
    { name: 'dev-alice', accountName: 'example-dev-alice', enabled: true, email: 'aws+dev-alice@example.com' },
  ];
  const stable = toStableProjects(validateOrganizationConfig(cfg));
  expect(stable).toEqual([
    {
      key: 'payments',
      envs: [
        { env: 'beta', accountName: 'payments-beta' },
        { env: 'prod', accountName: 'payments-prod' },
        { env: 'dev-alice', accountName: 'example-dev-alice' },
      ],
    },
  ]);
});

test('legacy per-env dns key fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].environments.beta.dns = { mode: 'shared', parentDomain: 'example.com' };
  expect(() => validateOrganizationConfig(cfg)).toThrow(/dns/i);
});

test('legacy topLevelAlias fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].dns = { topLevelAlias: { record: 'payments.example.com', targetEnv: 'prod' } };
  expect(() => validateOrganizationConfig(cfg)).toThrow(/dns/i);
});

test('legacy autoDelegate flag fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.dns = { parentDomains: ['example.com'], autoDelegateProjectZones: true };
  expect(() => validateOrganizationConfig(cfg)).toThrow(/autoDelegate|createHostedZone/i);
});

test('createHostedZone defaults false', () => {
  expect(validateOrganizationConfig(betaProdConfig()).dns.createHostedZone).toBe(false);
});

test('billing requires alert emails', () => {
  const empty = betaProdConfig() as any;
  empty.billing = { alertEmails: [] };
  expect(() => validateOrganizationConfig(empty)).toThrow(/alertEmails|email/i);
  const malformed = betaProdConfig() as any;
  malformed.billing = { alertEmails: ['not-an-email'] };
  expect(() => validateOrganizationConfig(malformed)).toThrow(/email/i);
});

test('thresholds default and validate', () => {
  expect(validateOrganizationConfig(betaProdConfig()).billing.monthlyThresholdsUsd).toEqual([1, 10, 25]);
  const unsorted = betaProdConfig() as any;
  unsorted.billing = { alertEmails: ['a@example.com'], monthlyThresholdsUsd: [25, 1] };
  expect(() => validateOrganizationConfig(unsorted)).toThrow(/ascending|threshold/i);
  const zero = betaProdConfig() as any;
  zero.billing = { alertEmails: ['a@example.com'], monthlyThresholdsUsd: [0] };
  expect(() => validateOrganizationConfig(zero)).toThrow();
});

test('unknown scps entry fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.security.scps = ['deny-gpu'];
  expect(() => validateOrganizationConfig(cfg)).toThrow(/scps/i);
});

test('gpu example off by default', () => {
  expect(validateOrganizationConfig(example).security.scps).toEqual([]);
});
