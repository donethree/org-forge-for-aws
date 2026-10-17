import { App } from 'aws-cdk-lib';
import { expect, test, vi } from 'vitest';
import { defaultSynthStacks, expectedTopologyStacks, runPhase2 } from '../lib/pipeline/phase2.js';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import type { GeneratedConfig } from '../lib/config/generate.js';

const config = validateOrganizationConfig(example);
const permissionOutputs = Object.fromEntries(
  Object.entries(config.identity.permissionSets).map(([name]) => [`PermissionSet${name.charAt(0).toUpperCase()}${name.slice(1)}Arn`, `arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-${name}`]),
);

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

const bootstrapOutputs = {
  OrgForgeBootstrapStack: { OrgInfraAccountId: '222222222222', SourceAccountId: '333333333333', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' },
  OrgForgeFoundationStack: { DnsAccountId: '444444444444', ImagesAccountId: '555555555555' },
  OrgForgeProjectExampleStack: { BetaAccountId: '666666666666', ProdAccountId: '777777777777' },
  OrgForgeAccessOwnershipStack: { PermissionSetOrganizationAdminArn: 'arn:aws:sso:::permissionSet/ssoins-x/ps-orgadmin-owned' },
};

function deps(overrides: Record<string, unknown> = {}) {
  const deploy = vi.fn().mockResolvedValue(bootstrapOutputs);
  const persist = vi.fn().mockResolvedValue(undefined);
  const init = vi.fn().mockResolvedValue({});
  return {
    preflight: vi.fn().mockResolvedValue({ ok: true, warnings: [], failures: [] }),
    checkStable: vi.fn().mockResolvedValue(undefined),
    synthStacks: vi.fn().mockReturnValue([{ stackName: 'OrgForgeFoundationStack', templateBody: '{}' }]),
    deploy,
    discover: vi.fn().mockResolvedValue({ organizationId: 'o-x', rootId: 'r-x', instances: [{ instanceArn: 'arn:new', identityStoreId: 'd-new' }] }),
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
  expect(generated.identityCenter).toEqual({
    instanceArn: 'arn:new',
    identityStoreId: 'd-new',
    permissionSetArns: { PermissionSetOrganizationAdminArn: 'arn:aws:sso:::permissionSet/ssoins-x/ps-orgadmin-owned' },
  });
  expect(d.persist).toHaveBeenCalledTimes(1);
  expect(d.init).toHaveBeenCalledWith(
    expect.objectContaining({ accounts: expect.arrayContaining([{ name: 'dns', accountId: '444444444444' }, expect.objectContaining({ name: 'example/beta', accountId: '666666666666' })]) }),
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
      return bootstrapOutputs;
    }),
  });
  await runPhase2(d, { ...input, extraManagementStacks: [{ stackName: 'OrgForgePoliciesStack', templateBody: '{}' }] });
  expect(seen).toEqual([
    ['OrgForgeFoundationStack', 'OrgForgeProjectExampleStack', 'OrgForgePoliciesStack', 'OrgForgeAccessOwnershipStack'],
  ]);
});

test('phase2 extras include billing and tiered policies', async () => {
  const seen: string[] = [];
  const d = deps({
    synthStacks: vi.fn().mockReturnValue([{ stackName: 'OrgForgeFoundationStack', templateBody: '{}' }]),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string; templateBody: string }[]) => {
      for (const s of stacks) {
        if (s.stackName === 'OrgForgeAccessOwnershipStack') continue;
        seen.push(`${s.stackName}:${s.templateBody}`);
      }
      return bootstrapOutputs;
    }),
  });
  await runPhase2(d, {
    ...input,
    extraManagementStacks: [
      { stackName: 'OrgForgePoliciesStack', templateBody: '{"policies":"tiered"}' },
      { stackName: 'OrgForgeBillingStack', templateBody: '{"budgets":3}' },
    ],
  });
  expect(seen).toEqual(['OrgForgeFoundationStack:{}', 'OrgForgePoliciesStack:{"policies":"tiered"}', 'OrgForgeBillingStack:{"budgets":3}']);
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
      OrgForgeAccessStack: { GroupIdOrgAdmins: 'g-1', GroupIdDevelopers: 'g-2', GroupIdReleaseApprovers: 'g-3', ...permissionOutputs },
      CentralDomainStack: {},
    }),
    verifyOrg: vi.fn().mockResolvedValue({ ok: true, failures: [] as string[] }),
    describePolicy: vi.fn().mockResolvedValue({}),
    attachmentOps: { listTargets: vi.fn().mockResolvedValue([]), attachPolicy: vi.fn().mockResolvedValue(undefined) },
    imagesEc2: vi.fn().mockResolvedValue({
      describeImages: vi.fn().mockResolvedValue([]),
      describeOwnedImages: vi.fn().mockResolvedValue([]),
      describeLaunchPermissions: vi.fn().mockResolvedValue([]),
      describeSnapshotPermissions: vi.fn().mockResolvedValue([]),
      setLaunchPermissions: vi.fn().mockResolvedValue(undefined),
      setSnapshotPermissions: vi.fn().mockResolvedValue(undefined),
    }),
    ...overrides,
  };
}

test('ownership stage deploys with topology before wave 1; assignments stage follows wave 1', async () => {
  const flagged = JSON.parse(JSON.stringify(example));
  flagged.dns = { parentDomains: ['example.com'], createHostedZone: true };
  const flaggedInput = { config: validateOrganizationConfig(flagged), previous: previous() };
  const calls: string[] = [];
  const d = {
    ...deps(),
    memberDeploy: vi.fn().mockImplementation(async (targets: { name: string }[]) => {
      calls.push(`member:${targets.map((t) => t.name).join(',')}`);
      return {};
    }),
    memberOutputs: vi.fn().mockResolvedValue({
      OrgForgeAccessStack: { GroupIdOrgAdmins: 'g-1', GroupIdDevelopers: 'g-2', GroupIdReleaseApprovers: 'g-3', ...permissionOutputs },
      CentralDomainStack: { ParentZoneExampleComId: 'Z1' },
    }),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string }[]) => {
      calls.push(`mgmt:${stacks.map((s) => s.stackName).join(',')}`);
      return bootstrapOutputs;
    }),
    verifyOrg: vi.fn().mockImplementation(async () => {
      calls.push('verify');
      return { ok: true, failures: [] as string[] };
    }),
    imagesEc2: vi.fn().mockResolvedValue({
      describeImages: vi.fn().mockResolvedValue([]),
      describeOwnedImages: vi.fn().mockResolvedValue([]),
      describeLaunchPermissions: vi.fn().mockResolvedValue([]),
      describeSnapshotPermissions: vi.fn().mockResolvedValue([]),
      setLaunchPermissions: vi.fn().mockResolvedValue(undefined),
      setSnapshotPermissions: vi.fn().mockResolvedValue(undefined),
    }),
  };
  await runPhase2(d, flaggedInput);
  expect(calls).toEqual([
    'mgmt:OrgForgeFoundationStack,OrgForgeAccessOwnershipStack',
    'member:access,dns-central,app-repos,images,pipeline-example',
    'mgmt:OrgForgeAccessAssignmentsStack',
    'verify',
  ]);
});

test('assignments stage consumes owned ARNs first and wave-1 ARNs second, and mints no permission sets', async () => {
  const base = memberDeps();
  const d = {
    ...deps(),
    ...base,
    memberDeploy: vi.fn().mockResolvedValue({}),
    memberOutputs: vi.fn().mockResolvedValue({
      OrgForgeAccessStack: {
        GroupIdOrgAdmins: 'g-1',
        PermissionSetPlatformOperatorArn: 'arn:aws:sso:::permissionSet/ssoins-x/ps-platform',
        PermissionSetReleaseApproverArn: 'arn:aws:sso:::permissionSet/ssoins-x/ps-release',
      },
    }),
    verifyOrg: vi.fn().mockResolvedValue({ ok: true, failures: [] as string[] }),
  };
  await runPhase2(d, input);
  const deployMock = d.deploy as ReturnType<typeof vi.fn>;
  const ownershipCall = deployMock.mock.calls[0][0].find((s: { stackName: string }) => s.stackName === 'OrgForgeAccessOwnershipStack');
  expect(ownershipCall?.templateBody).toContain('PermissionSetOrganizationAdmin');
  const assignmentsCall = deployMock.mock.calls[1][0][0];
  expect(assignmentsCall.stackName).toBe('OrgForgeAccessAssignmentsStack');
  const template = assignmentsCall.templateBody as string;
  expect(template).not.toContain('AWS::SSO::PermissionSet');
  expect(template).toContain('arn:aws:sso:::permissionSet/ssoins-x/ps-orgadmin-owned'); // owned ARN wins
  expect(template).toContain('"g-1"'); // group id from wave-1 outputs
  expect(template).not.toContain('"arn:old"');
});

test('ownership-stage ARNs take precedence over same-key wave-1 outputs', async () => {
  const base = memberDeps();
  const d = {
    ...deps(),
    ...base,
    memberDeploy: vi.fn().mockResolvedValue({}),
    memberOutputs: vi.fn().mockResolvedValue({
      OrgForgeAccessStack: {
        GroupIdOrgAdmins: 'g-1',
        // stale duplicate publication of the same output key from wave 1
        PermissionSetOrganizationAdminArn: 'arn:aws:sso:::permissionSet/ssoins-x/ps-stale-wave1',
      },
    }),
    verifyOrg: vi.fn().mockResolvedValue({ ok: true, failures: [] as string[] }),
  };
  await runPhase2(d, input);
  const deployMock = d.deploy as ReturnType<typeof vi.fn>;
  const template = deployMock.mock.calls[1][0][0].templateBody as string;
  expect(template).toContain('arn:aws:sso:::permissionSet/ssoins-x/ps-orgadmin-owned');
  expect(template).not.toContain('ps-stale-wave1');
});

test('member failure aborts before verify', async () => {
  const d = {
    ...deps(),
    ...memberDeps({ memberDeploy: vi.fn().mockRejectedValue(new Error('dns blew up')) }),
  };
  await expect(runPhase2(d, input)).rejects.toThrow(/dns blew up/);
  expect((d.verifyOrg as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
});

test('phase-2 verify list names the live ownership and assignments stages', () => {
  const list = expectedTopologyStacks(['payments']);
  expect(list).toContain('OrgForgeAccessOwnershipStack');
  expect(list).toContain('OrgForgeAccessAssignmentsStack');
  expect(list).not.toContain('OrgForgeAccessManagementStack');
  expect(list).toContain('OrgForgeProjectPaymentsStack');
});

test('adopted policy content is verified before any topology deploy', async () => {
  const calls: string[] = [];
  const goodContent = {
    Statement: [
      {
        Effect: 'Deny',
        Action: ['organizations:LeaveOrganization', 'account:CloseAccount'],
        Resource: '*',
      },
    ],
  };
  const d = {
    ...deps(),
    ...memberDeps(),
    describePolicy: vi.fn().mockImplementation(async (id: string) => {
      calls.push(`describe:${id}`);
      return goodContent;
    }),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string }[]) => {
      calls.push(`deploy:${stacks.map((s) => s.stackName).join(',')}`);
      return bootstrapOutputs;
    }),
  };
  await runPhase2(d, { ...input, adoptedPolicyId: 'p-1' });
  expect(calls.indexOf('describe:p-1')).toBe(0);
  expect(calls.findIndex((c) => c.startsWith('deploy:'))).toBeGreaterThan(0);
});

test('adopted content mismatch aborts before deploy and attach', async () => {
  const calls: string[] = [];
  const d = {
    ...deps(),
    ...memberDeps(),
    describePolicy: vi.fn().mockImplementation(async (id: string) => {
      calls.push(`describe:${id}`);
      return { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] };
    }),
    deploy: vi.fn().mockImplementation(async (stacks: { stackName: string }[]) => {
      calls.push(`deploy:${stacks.map((s) => s.stackName).join(',')}`);
      return bootstrapOutputs;
    }),
  };
  await expect(runPhase2(d, { ...input, adoptedPolicyId: 'p-1' })).rejects.toThrow(/deny/i);
  expect(calls.filter((c) => c.startsWith('deploy:'))).toEqual([]);
  expect((d as unknown as { attachmentOps: { attachPolicy: ReturnType<typeof vi.fn> } }).attachmentOps.attachPolicy).not.toHaveBeenCalled();
});

function amiEc2(imageId: string) {
  return {
    describeImages: vi.fn().mockResolvedValue([{ imageId, snapshots: [], encrypted: false }]),
    describeOwnedImages: vi.fn().mockResolvedValue([]),
    describeLaunchPermissions: vi.fn().mockResolvedValue([]),
    describeSnapshotPermissions: vi.fn().mockResolvedValue([]),
    setLaunchPermissions: vi.fn().mockResolvedValue(undefined),
    setSnapshotPermissions: vi.fn().mockResolvedValue(undefined),
  };
}

function sharedInput() {
  const shared = JSON.parse(JSON.stringify(example));
  shared.foundation.images.amiShares = [{ name: 'gpu', amiIds: ['ami-0abc123'], projects: ['example'] }];
  return { config: validateOrganizationConfig(shared), previous: previous() };
}

test('ami shares resolve to env account IDs', async () => {
  const ec2 = amiEc2('ami-0abc123');
  const d = { ...deps(), ...memberDeps(), imagesEc2: vi.fn().mockResolvedValue(ec2) };
  await runPhase2(d, sharedInput());
  expect(ec2.describeImages).toHaveBeenCalledWith(['ami-0abc123']);
  expect(ec2.setLaunchPermissions).toHaveBeenCalledWith('ami-0abc123', ['666666666666', '777777777777'], []);
});

test('images client factory is invoked once with the discovered images account', async () => {
  const ec2 = amiEc2('ami-0abc123');
  const factory = vi.fn().mockResolvedValue(ec2);
  const d = { ...deps(), ...memberDeps(), imagesEc2: factory };
  const prev = previous();
  await runPhase2(d, {
    config: validateOrganizationConfig((() => {
      const shared = JSON.parse(JSON.stringify(example));
      shared.foundation.images.amiShares = [{ name: 'gpu', amiIds: ['ami-0abc123'], projects: ['example'] }];
      return shared;
    })()),
    previous: { ...prev, accountIds: { ...prev.accountIds, images: '999999999999' } },
  });
  expect(factory).toHaveBeenCalledTimes(1);
  expect(factory).toHaveBeenCalledWith('555555555555'); // generated wins over previous
});

test('init receives per-env region lists from deployRegions', async () => {
  const flagged = JSON.parse(JSON.stringify(example));
  flagged.projects[0].environments.prod.deployRegions = ['eu-west-1'];
  const initDeps = { init: vi.fn().mockResolvedValue({}) };
  const d = { ...deps(initDeps), ...memberDeps() };
  await runPhase2(d, { config: validateOrganizationConfig(flagged), previous: previous() });
  const passed = (d.init as ReturnType<typeof vi.fn>).mock.calls[0][0];
  const prod = passed.accounts.find((a: { name: string }) => a.name === 'example/prod');
  expect(prod).toEqual(expect.objectContaining({ accountId: '777777777777', projectKey: 'example', regions: ['eu-west-1'] }));
  const beta = passed.accounts.find((a: { name: string }) => a.name === 'example/beta');
  expect(beta.regions).toBeUndefined(); // no deployRegions → home-region only
});

test('ami shares without ec2 wiring fail closed', async () => {
  const d = { ...deps(), ...memberDeps(), imagesEc2: undefined };
  await expect(runPhase2(d, sharedInput())).rejects.toThrow(/imagesEc2|wiring/i);
});