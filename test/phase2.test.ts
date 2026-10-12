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

test('extra stack failure aborts before persist', async () => {
  const d = deps({
    deploy: vi.fn().mockRejectedValue(new Error('policies failed')),
  });
  await expect(runPhase2(d, { ...input, extraManagementStacks: [{ stackName: 'OrgForgePoliciesStack', templateBody: '{}' }] })).rejects.toThrow(/policies failed/);
  expect(d.persist).not.toHaveBeenCalled();
  expect(d.init).not.toHaveBeenCalled();
});
