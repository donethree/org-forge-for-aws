import { App } from 'aws-cdk-lib';
import { expect, test, vi } from 'vitest';
import { defaultSynthStacks, runPhase2 } from '../lib/pipeline/phase2.js';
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
    ouIds: { infrastructure: 'ou-infra', applications: 'ou-apps' },
    accountIds: { orgInfra: '222222222222', source: '333333333333' },
    identityCenter: { instanceArn: 'arn:old', identityStoreId: 'd-old' },
  };
}

function deps(overrides: Record<string, unknown> = {}) {
  const deploy = vi.fn().mockResolvedValue({
    OrgForgeBootstrapStack: { OrgInfraAccountId: '222222222222', SourceAccountId: '333333333333', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' },
    OrgForgeFoundationStack: { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' },
    OrgForgeProjectExampleStack: { BetaAccountId: '666666666666', ProdAccountId: '777777777777' },
  });
  const persist = vi.fn().mockResolvedValue(undefined);
  const init = vi.fn().mockResolvedValue({});
  return {
    preflight: vi.fn().mockResolvedValue({ ok: true, warnings: [], failures: [] }),
    checkStable: vi.fn().mockResolvedValue(undefined),
    synthStacks: vi.fn().mockReturnValue([{ stackName: 'OrgForgeFoundationStack', templateBody: '{}' }]),
    deploy,
    discover: vi.fn().mockResolvedValue({ organizationId: 'o-x', rootId: 'r-x', instances: [] }),
    persist,
    init,
    ...overrides,
  };
}

const input = { config, previous: previous() };

test('aborts pre-change on preflight failure', async () => {
  const d = deps({ preflight: vi.fn().mockResolvedValue({ ok: false, warnings: [], failures: ['bad'] }) });
  await expect(runPhase2(d, input)).rejects.toThrow(/preflight/i);
  expect(d.deploy).not.toHaveBeenCalled();
  expect(d.persist).not.toHaveBeenCalled();
});

test('aborts on rename gate', async () => {
  const d = deps({ checkStable: vi.fn().mockRejectedValue(new Error('possible project rename')) });
  await expect(runPhase2(d, input)).rejects.toThrow(/rename/i);
  expect(d.deploy).not.toHaveBeenCalled();
});

test('full pass writes committed generated file and inits accounts', async () => {
  const d = deps();
  const generated = await runPhase2(d, input);
  expect(generated.accountIds.dns).toBe('444444444444');
  expect(generated.accountIds.projects).toEqual({ example: { beta: '666666666666', prod: '777777777777' } });
  expect(generated.identityCenter).toEqual({ instanceArn: 'arn:old', identityStoreId: 'd-old' });
  expect(d.persist).toHaveBeenCalledTimes(1);
  expect(d.init).toHaveBeenCalledWith(
    expect.objectContaining({ accounts: expect.arrayContaining([{ name: 'dns', accountId: '444444444444' }, { name: 'example/beta', accountId: '666666666666' }]) }),
  );
});

test('defaultSynthStacks renders foundation and project templates', () => {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = defaultSynthStacks(app, config, { infrastructure: 'ou-infra', applications: 'ou-apps' });
  expect(stacks.map((s) => s.stackName)).toEqual(['OrgForgeFoundationStack', 'OrgForgeProjectExampleStack']);
  expect(stacks[0].templateBody).toContain('AWS::Organizations::Account');
});

test('extra management stacks deploy after projects', async () => {
  const seen: string[][] = [];
  const d = deps({
    synthStacks: vi.fn().mockReturnValue([
      { stackName: 'OrgForgeFoundationStack', templateBody: '{}' },
      { stackName: 'OrgForgeProjectExampleStack', templateBody: '{}' },
    ]),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string }[]) => {
      seen.push(stacks.map((s) => s.stackName));
      return {
        OrgForgeBootstrapStack: { OrgInfraAccountId: '222222222222', SourceAccountId: '333333333333', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' },
        OrgForgeFoundationStack: { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' },
        OrgForgeProjectExampleStack: { BetaAccountId: '666666666666', ProdAccountId: '777777777777' },
      };
    }),
  });
  await runPhase2(d, { ...input, extraManagementStacks: [{ stackName: 'OrgForgePoliciesStack', templateBody: '{}' }] });
  expect(seen).toEqual([['OrgForgeFoundationStack', 'OrgForgeProjectExampleStack', 'OrgForgePoliciesStack']]);
});

test('phase2 extras include billing and tiered policies', async () => {
  const seen: string[][] = [];
  const d = deps({
    synthStacks: vi.fn().mockReturnValue([{ stackName: 'OrgForgeFoundationStack', templateBody: '{}' }]),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string; templateBody: string }[]) => {
      seen.push(stacks.map((s) => `${s.stackName}:${s.templateBody}`));
      return {
        OrgForgeBootstrapStack: { OrgInfraAccountId: '222222222222', SourceAccountId: '333333333333', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' },
        OrgForgeFoundationStack: { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' },
        OrgForgeProjectExampleStack: { BetaAccountId: '666666666666', ProdAccountId: '777777777777' },
      };
    }),
  });
  await runPhase2(d, {
    ...input,
    extraManagementStacks: [
      { stackName: 'OrgForgePoliciesStack', templateBody: '{"policies":"tiered"}' },
      { stackName: 'OrgForgeBillingStack', templateBody: '{"budgets":3}' },
    ],
  });
  expect(seen).toEqual([
    ['OrgForgeFoundationStack:{}', 'OrgForgePoliciesStack:{"policies":"tiered"}', 'OrgForgeBillingStack:{"budgets":3}'],
  ]);
});

test('extra stack failure aborts before persist', async () => {
  const d = deps({
    deploy: vi.fn().mockRejectedValue(new Error('policies failed')),
  });
  await expect(runPhase2(d, { ...input, extraManagementStacks: [{ stackName: 'OrgForgePoliciesStack', templateBody: '{}' }] })).rejects.toThrow(/policies failed/);
  expect(d.persist).not.toHaveBeenCalled();
  expect(d.init).not.toHaveBeenCalled();
});

function memberDeps(overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  return {
    order,
    memberDeploy: vi.fn().mockImplementation(async (targets: { stackName: string }[]) => {
      order.push(`deploy:${targets.map((t) => t.stackName).join(',')}`);
      return {};
    }),
    memberOutputs: vi.fn().mockResolvedValue({
      OrgForgeAccessStack: { GroupIdOrgAdmins: 'g-1', GroupIdDevelopers: 'g-2', GroupIdReleaseApprovers: 'g-3' },
      CentralDomainStack: {},
    }),
    verifyOrg: vi.fn().mockResolvedValue({ ok: true, failures: [] as string[] }),
    describePolicy: vi.fn().mockResolvedValue({}),
    attachmentOps: { listTargets: vi.fn().mockResolvedValue([]), attachPolicy: vi.fn().mockResolvedValue(undefined) },
    ...overrides,
  };
}

test('member phase order is access, dns-central, children, repos, images, pipelines, verify', async () => {
  const delegated = JSON.parse(JSON.stringify(example));
  delegated.projects[0].environments.beta.dns = { mode: 'delegated', parentDomain: 'example.com' };
  const delegatedInput = { config: validateOrganizationConfig(delegated), previous: previous() };
  const calls: string[] = [];
  const topologyOutputs = {
    OrgForgeBootstrapStack: { OrgInfraAccountId: '222222222222', SourceAccountId: '333333333333', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' },
    OrgForgeFoundationStack: { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' },
    OrgForgeProjectExampleStack: { BetaAccountId: '666666666666', ProdAccountId: '777777777777' },
  };
  const d = {
    ...deps(),
    memberDeploy: vi.fn().mockImplementation(async (targets: { name: string }[]) => {
      calls.push(`member:${targets.map((t) => t.name).join(',')}`);
      return {};
    }),
    memberOutputs: vi.fn().mockResolvedValue({
      OrgForgeAccessStack: { GroupIdOrgAdmins: 'g-1', GroupIdDevelopers: 'g-2', GroupIdReleaseApprovers: 'g-3' },
      CentralDomainStack: { ParentZoneExampleComId: 'Z1' },
    }),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string }[]) => {
      calls.push(`mgmt:${stacks.map((s) => s.stackName).join(',')}`);
      return topologyOutputs;
    }),
    verifyOrg: vi.fn().mockImplementation(async () => {
      calls.push('verify');
      return { ok: true, failures: [] as string[] };
    }),
  };
  await runPhase2(d, delegatedInput);
  expect(calls).toEqual([
    'mgmt:OrgForgeFoundationStack',
    'member:access,dns-central,app-repos,images,pipeline-example',
    'mgmt:OrgForgeAccessManagementStack',
    'member:dns-beta.example.example.com',
    'verify',
  ]);
});

test('member failure aborts before verify', async () => {
  const d = {
    ...deps(),
    ...memberDeps({ memberDeploy: vi.fn().mockRejectedValue(new Error('dns blew up')) }),
  };
  await expect(runPhase2(d, input)).rejects.toThrow(/dns blew up/);
  expect((d.verifyOrg as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
});

test('adopted content mismatch aborts before attach', async () => {
  const d = {
    ...deps(),
    ...memberDeps(),
    describePolicy: vi.fn().mockResolvedValue({ Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }),
  };
  await expect(runPhase2(d, { ...input, adoptedPolicyId: 'p-1' })).rejects.toThrow(/deny/i);
  expect(((d as unknown as { attachmentOps: { attachPolicy: ReturnType<typeof vi.fn> } }).attachmentOps.attachPolicy)).not.toHaveBeenCalled();
});

test('planner warnings surface during member phase', async () => {
  const aliased = JSON.parse(JSON.stringify(example));
  aliased.projects[0].dns = { topLevelAlias: { record: 'example.example.com', targetEnv: 'prod' } };
  const aliasedInput = { config: validateOrganizationConfig(aliased), previous: previous() };
  const warned: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warned.push(String(message));
  };
  try {
    const d = { ...deps(), ...memberDeps() };
    await runPhase2(d, aliasedInput);
  } finally {
    console.warn = originalWarn;
  }
  expect(warned.join('\n')).toMatch(/target/i);
});
