import { expect, test } from 'vitest';
import { assertStableKeys, toStableProjects, validateOrganizationConfig } from '../lib/config/schema.js';
import example from '../config/organization.config.example.js';

function betaProdConfig(overrides: Record<string, unknown> = {}) {
  return {
    organizationName: 'example-org',
    homeRegion: 'us-west-2',
    accountEmail: { domain: 'example.com', localPartPrefix: 'aws' },
    foundation: {
      orgInfra: { accountName: 'org-infra' },
      source: { accountName: 'source' },
      dns: { accountName: 'dns', enabled: true },
      images: { accountName: 'images', enabled: true },
    },
    identity: {
      enabled: true,
      identitySource: 'identity-center-directory',
      groups: ['OrgAdmins'],
      permissionSets: { PlatformOperator: { sessionHours: 4, policies: ['arn:aws:iam::aws:policy/ReadOnlyAccess'] } },
      delegatedAdminAccount: 'org-infra',
    },
    dns: { parentDomains: ['example.com'] },
    security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', extraScps: [] },
    billing: { alertEmails: ['aws-billing@example.com'] },
    projects: [
      {
        key: 'payments',
        repository: 'payments',
        environments: {
          beta: { accountName: 'payments-beta', enabled: true, email: 'aws+payments-beta@example.com' },
          prod: { accountName: 'payments-prod', enabled: true, email: 'aws+payments-prod@example.com' },
        },
        pipeline: { requireProductionApproval: true },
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

test('prod without approval contract fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.projects[0].pipeline.requireProductionApproval = false;
  expect(() => validateOrganizationConfig(cfg)).toThrow(/approval/i);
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

test('pascal-colliding project keys fail together', () => {
  const cfg = betaProdConfig() as any;
  const proj = (key: string, email: string, accountName: string) => ({
    key,
    repository: false as const,
    environments: { beta: { accountName, enabled: true, email } },
    pipeline: { requireProductionApproval: false },
  });
  cfg.projects = [
    ...cfg.projects,
    proj('my-app', 'aws+my-app-beta@example.com', 'my-app-beta'),
    proj('my--app', 'aws+my-app-beta2@example.com', 'my--app-beta'),
  ];
  expect(() => validateOrganizationConfig(cfg)).toThrow(/collide/i);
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

test('unknown extraScps entry fails', () => {
  const cfg = betaProdConfig() as any;
  cfg.security.extraScps = ['deny-gpu'];
  expect(() => validateOrganizationConfig(cfg)).toThrow(/deny-gpu-instances|extraScps/i);
});

test('gpu example off by default', () => {
  expect(validateOrganizationConfig(example).security.extraScps).toEqual([]);
});

test('amiShares defaults empty', () => {
  expect(validateOrganizationConfig(betaProdConfig()).foundation.images.amiShares).toEqual([]);
});

test('bad ami share entries fail', () => {
  const badId = betaProdConfig() as any;
  badId.foundation.images.amiShares = [{ name: 'gpu', amiIds: ['ami-xyz'], projects: ['payments'] }];
  expect(() => validateOrganizationConfig(badId)).toThrow(/ami/i);
  const badProject = betaProdConfig() as any;
  badProject.foundation.images.amiShares = [{ name: 'gpu', amiIds: ['ami-0abc123'], projects: ['nope'] }];
  expect(() => validateOrganizationConfig(badProject)).toThrow(/project/i);
  const dup = betaProdConfig() as any;
  dup.foundation.images.amiShares = [
    { name: 'gpu', amiIds: ['ami-0abc123'], projects: ['payments'] },
    { name: 'gpu', amiIds: ['ami-0def456'], projects: ['payments'] },
  ];
  expect(() => validateOrganizationConfig(dup)).toThrow(/duplicate/i);
  const empty = betaProdConfig() as any;
  empty.foundation.images.amiShares = [{ name: 'gpu', amiIds: [], projects: ['payments'] }];
  expect(() => validateOrganizationConfig(empty)).toThrow();
});
