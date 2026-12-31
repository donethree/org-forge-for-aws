import { describe, expect, it, vi } from 'vitest';
import { canDetachPortalAlias, planPortalTransition, type PortalDeploymentEvidence } from '../lib/portal/transitions.js';
import { readPortalFoundationProjection, validatePortalPipelineProjection } from '../lib/portal/bindings.js';
import { groupId, identityCenterRegion, identityStoreId, instanceArn, permissionSetArn, portalNativeFixture } from './fixtures/portal-native.js';

const orgInfraAccountId = '222222222222';
const homeRegion = 'us-west-2';
const defaultHost = 'dabc123.cloudfront.net';
const hostname = 'forge.example.com';
const acs = (host: string) => `https://${host}/auth/saml/acs`;
const enabled = { enabled: true, allowedCountries: ['US'] } as const;
const plain = { ...enabled, allowedCountries: ['US'] };
const custom = { ...plain, hostname };
const edge = {
  distributionArn: `arn:aws:cloudfront::${orgInfraAccountId}:distribution/EABC123`,
  defaultHost,
  webAclArn: `arn:aws:wafv2:us-east-1:${orgInfraAccountId}:global/webacl/OrgForgePortal/a84c8e33-f5c5-4e12-90d3-d79f233e7afa`,
  subscriptionArn: `arn:aws:pricingplanmanager:us-east-1:${orgInfraAccountId}:subscription/abc-123`,
};
const zone = {
  hostname, id: 'ZABCDE123', nameServers: ['ns-1.awsdns-01.com', 'ns-2.awsdns-02.net', 'ns-3.awsdns-03.org', 'ns-4.awsdns-04.co.uk'],
};
const certificate = {
  hostname, hostedZoneId: zone.id, status: 'ISSUED',
  arn: `arn:aws:acm:us-east-1:${orgInfraAccountId}:certificate/4c03d533-3194-42e4-9562-9aa0d8f9b9f1`,
};
const alias = { hostname, hostedZoneId: zone.id, certificateArn: certificate.arn };
const verifiedDefault = { host: defaultHost, distributionArn: edge.distributionArn };
const verifiedAlias = { host: hostname, distributionArn: edge.distributionArn };
const free = {
  outcome: 'observed' as const, region: 'us-east-1', arn: edge.subscriptionArn,
  status: 'ACTIVE', currentTier: 'FREE', resourceArns: [edge.distributionArn, edge.webAclArn],
};
const freeWithZone = { ...free, resourceArns: [...free.resourceArns, `arn:aws:route53:::hostedzone/${zone.id}`] };

function installed(): Extract<PortalDeploymentEvidence, { installation: 'installed' }> {
  return { installation: 'installed', orgInfraAccountId, homeRegion, edge, subscription: free,
    ingress: { mode: 'open', canonicalHost: defaultHost, boundDistributionArn: edge.distributionArn },
    https: [verifiedDefault], registeredAcsUrl: acs(defaultHost) };
}
function staged(): ReturnType<typeof installed> {
  return { ...installed(), edge: { ...edge, alias }, zone, certificate,
    delegation: { outcome: 'observed', hostname, nameServers: [...zone.nameServers].reverse().map((ns) => ns.toUpperCase() + '.') },
    subscription: freeWithZone, https: [verifiedDefault, verifiedAlias] };
}

describe('portal transition planning over pinned readback (no operations)', () => {
  it('leaves proven absence off, but never treats unavailable readback as a new installation', () => {
    expect(planPortalTransition({ enabled: false }, { installation: 'absent' })).toBe('none');
    expect(planPortalTransition(plain, { installation: 'absent' })).toBe('close');
    expect(() => planPortalTransition({ enabled: false }, { installation: 'unknown' })).toThrow(/installation readback/i);
    expect(() => planPortalTransition(plain, { installation: 'unknown' })).toThrow(/installation readback/i);
  });

  it('keeps initial bootstrap closed until default HTTPS, exact ingress, and approved default ACS are present', () => {
    const live = installed();
    const ingress = { mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'never-opened' as const } };
    expect(planPortalTransition(plain, { ...live, ingress, registeredAcsUrl: undefined })).toBe('close');
    expect(planPortalTransition(plain, { ...live, ingress: { ...ingress, boundDistributionArn: undefined } })).toBe('close');
    expect(planPortalTransition(plain, { ...live, ingress, https: [{ ...verifiedDefault, distributionArn: `${edge.distributionArn}X` }] })).toBe('close');
    expect(planPortalTransition(plain, { ...live, ingress, registeredAcsUrl: acs(hostname) })).toBe('close');
    expect(planPortalTransition(plain, { ...live, ingress })).toBe('serve-default');
    expect(planPortalTransition(plain, live)).toBe('none');
  });

  it('requires durable closure of both API and sign-in before disabled can remove controls', () => {
    const live = installed();
    const closed = { ...live, ingress: { mode: 'closed' as const } };
    const closure = { apiDenied: true, signInDenied: true, mode: 'closed', durable: true } as const;
    expect(planPortalTransition({ ...plain, suspended: true }, live)).toBe('close');
    for (const state of [live, closed, { ...closed, closure: { ...closure, signInDenied: false } }, { ...closed, closure: { ...closure, apiDenied: false } }]) {
      expect(() => planPortalTransition({ enabled: false }, state)).toThrow(/durable closure/i);
    }
    expect(planPortalTransition({ enabled: false }, { ...closed, closure })).toBe('none');
    expect(planPortalTransition({ ...plain, suspended: true }, { ...closed, closure })).toBe('none');
  });

  it('prepares the zone, waits on exact parent NS, then stages without changing the canonical host', () => {
    const live = installed();
    expect(planPortalTransition(custom, live)).toBe('prepare-zone');
    expect(planPortalTransition(custom, { ...live, zone })).toBe('await-delegation');
    const partial = { outcome: 'observed' as const, hostname, nameServers: zone.nameServers.slice(1) };
    expect(planPortalTransition(custom, { ...live, zone, delegation: partial, certificate })).toBe('await-delegation');
    expect(planPortalTransition(custom, { ...live, zone, delegation: { ...partial, nameServers: zone.nameServers } })).toBe('stage-alias');
    expect(planPortalTransition(custom, staged())).toBe('none'); // Alias is already staged; old ACS is still in use.
  });

  it('activates the alias only with TLS on both hosts, issued cert in the same owned zone, and exact new ACS', () => {
    const live = { ...staged(), registeredAcsUrl: acs(hostname) };
    expect(planPortalTransition(custom, { ...live, https: [verifiedDefault] })).toBe('close');
    expect(planPortalTransition(custom, { ...live, certificate: { ...certificate, status: 'PENDING_VALIDATION' } })).toBe('close');
    expect(planPortalTransition(custom, { ...live, certificate: { ...certificate, hostedZoneId: 'ZFOREIGN' } })).toBe('close');
    expect(planPortalTransition(custom, { ...live, registeredAcsUrl: `${acs(hostname)}?x=1` })).toBe('close');
    expect(planPortalTransition(custom, live)).toBe('activate-custom');
    expect(planPortalTransition(custom, { ...live, ingress: { mode: 'open', canonicalHost: hostname, boundDistributionArn: edge.distributionArn } })).toBe('none');
  });

  it.each([
    undefined,
    { outcome: 'missing' }, { outcome: 'failed' }, { outcome: 'quota' }, { outcome: 'region-denied' },
    { ...free, status: 'SYNC_IN_PROGRESS' }, { ...free, status: 'FAILED' }, { ...free, currentTier: 'PRO' }, { ...free, region: 'us-west-2' },
    { ...free, arn: `${free.arn}-different` },
    { ...free, resourceArns: [edge.distributionArn, `${edge.webAclArn}-different`] },
    { ...free, resourceArns: [...free.resourceArns, free.resourceArns[1]] },
  ] as const)('cannot open when native Free enrollment is not exact: %#', (subscription) => {
    const live = installed();
    const ingress = { mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'never-opened' as const } };
    expect(planPortalTransition(plain, { ...live, ingress, subscription })).toBe('close');
  });

  it('cannot open with a matching but regionless subscription ARN', () => {
    const live = installed();
    const arn = free.arn.replace('us-east-1', '');
    const ingress = { mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'never-opened' as const } };
    expect(planPortalTransition(plain, { ...live, ingress, edge: { ...edge, subscriptionArn: arn }, subscription: { ...free, arn } })).toBe('close');
  });

  it('does not activate on a staged alias with pending or misbound subscription zone', () => {
    const live = { ...staged(), registeredAcsUrl: acs(hostname) };
    expect(planPortalTransition(custom, { ...live, subscription: free })).toBe('close');
    expect(planPortalTransition(custom, { ...live, subscription: { ...freeWithZone, resourceArns: [...free.resourceArns, 'arn:aws:route53:::hostedzone/ZFOREIGN'] } })).toBe('close');
    expect(planPortalTransition(custom, { ...live, edge: { ...live.edge!, subscriptionArn: free.arn.replace(orgInfraAccountId, '333333333333') } })).toBe('close');
  });

  it('never falls back automatically; restore requires exact default ACS, and detachment requires withdrawn delegation', () => {
    const live = { ...staged(), ingress: { mode: 'open' as const, canonicalHost: hostname, boundDistributionArn: edge.distributionArn }, registeredAcsUrl: acs(hostname) };
    expect(planPortalTransition(custom, { ...live, https: [verifiedDefault] })).toBe('close');
    expect(planPortalTransition(plain, live)).toBe('none'); // Wait for explicit coordinated ACS change.
    const ready = { ...live, https: [verifiedDefault], registeredAcsUrl: acs(defaultHost) };
    expect(planPortalTransition(plain, ready)).toBe('restore-default');
    expect(canDetachPortalAlias(plain, ready)).toBe(false);
    const restored = { ...ready, ingress: { ...ready.ingress, canonicalHost: defaultHost } };
    expect(canDetachPortalAlias(plain, restored)).toBe(false);
    expect(canDetachPortalAlias(plain, { ...restored, delegation: { outcome: 'unknown' } })).toBe(false);
    const withdrawn = { ...restored, delegation: { outcome: 'withdrawn' as const, hostname } };
    expect(canDetachPortalAlias(plain, withdrawn)).toBe(true);
    expect(canDetachPortalAlias(custom, withdrawn)).toBe(false);
  });

  it('does not treat missing or unknown canonical history as a never-opened installation', () => {
    const closed = { mode: 'closed' as const, boundDistributionArn: edge.distributionArn };
    const unknown = { ...closed, canonicalHistory: { state: 'unknown' as const } };
    for (const ingress of [closed, unknown]) {
      expect(planPortalTransition(plain, { ...installed(), ingress })).toBe('close');
      expect(planPortalTransition(custom, { ...staged(), ingress, registeredAcsUrl: acs(hostname) })).toBe('close');
    }
  });

  it('retains the custom canonical host across closure and requires explicit restoration to default', () => {
    const live = { ...staged(), ingress: { mode: 'open' as const, canonicalHost: hostname, boundDistributionArn: edge.distributionArn }, registeredAcsUrl: acs(hostname) };
    expect(planPortalTransition(custom, { ...live, https: [verifiedDefault] })).toBe('close');
    const closed = { ...live, https: [verifiedDefault], ingress: {
      mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'known' as const, host: hostname },
    } };
    expect(planPortalTransition(custom, { ...closed, registeredAcsUrl: acs(defaultHost) })).toBe('close');
    expect(planPortalTransition(plain, closed)).toBe('close');
    expect(planPortalTransition(plain, { ...closed, registeredAcsUrl: `${acs(defaultHost)}?x=1` })).toBe('close');
    const restore = { ...closed, registeredAcsUrl: acs(defaultHost) };
    expect(planPortalTransition(plain, restore)).toBe('restore-default');
    expect(canDetachPortalAlias(plain, { ...restore, delegation: { outcome: 'withdrawn', hostname } })).toBe(false);
  });

  it('can reopen only the healthy canonical custom host when the custom intent remains', () => {
    const closed = { ...staged(), registeredAcsUrl: acs(hostname), ingress: {
      mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'known' as const, host: hostname },
    } };
    expect(planPortalTransition(custom, { ...closed, https: [verifiedDefault] })).toBe('close');
    expect(planPortalTransition(plain, closed)).toBe('close');
    expect(planPortalTransition(custom, closed)).toBe('activate-custom');
  });

  it('can reopen a verified former default host with the exact default ACS', () => {
    const live = installed();
    const ingress = { mode: 'closed' as const, boundDistributionArn: edge.distributionArn, canonicalHistory: { state: 'known' as const, host: defaultHost } };
    expect(planPortalTransition(plain, { ...live, ingress })).toBe('serve-default');
  });
});

describe('portal foundation projection', () => {
  const organizationPipelineArn = 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline';

  it('binds loadInventory resources, exact management assignment and every account-assignment page', async () => {
    const { options, tuple } = portalNativeFixture();
    const readAssignments = vi.fn()
      .mockResolvedValueOnce({ AccountAssignments: [tuple], NextToken: 'continue' })
      .mockResolvedValueOnce({ AccountAssignments: [] });
    const result = await readPortalFoundationProjection({ ...options, readAssignments });
    expect(readAssignments.mock.calls).toEqual([
      [identityCenterRegion, { AccountId: orgInfraAccountId, InstanceArn: instanceArn, PermissionSetArn: permissionSetArn }],
      [identityCenterRegion, { AccountId: orgInfraAccountId, InstanceArn: instanceArn, PermissionSetArn: permissionSetArn, NextToken: 'continue' }],
    ]);
    expect(result.entitlement).toEqual({ instanceArn, identityStoreId, groupId, permissionSetArn, orgInfraAccountId, identityCenterRegion });
    expect(result.identityStoreOwnerAccountId).toBe('111111111111');
    expect(result.data).toEqual({ version: 1, orgInfraAccountId, managementAccountId: '111111111111', homeRegion,
      organizationPipelineArn, projects: [{ key: 'payments', name: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }], projectPipelines: [] });
  });

  it('refuses a correctly named foreign stack and an unregistered correct-looking stack', async () => {
    const f = portalNativeFixture();
    const name = 'OrganizationPipelineStack';
    const old = f.member[name].stackId;
    f.member[name].stackId = old.replace(orgInfraAccountId, '333333333333');
    await expect(readPortalFoundationProjection(f.options)).rejects.toThrow(/native ownership/i);
    f.member[name].stackId = old;
    delete f.root.targetStates![`member/${orgInfraAccountId}/${homeRegion}/${name}`];
    await expect(readPortalFoundationProjection(f.options)).rejects.toThrow(/registered ownership/i);
  });

  it('does not accept unowned permission-set output or unchecked native assignment', async () => {
    const f = portalNativeFixture();
    f.snapshots.OrgForgeAccessOwnershipStack.template.Outputs![f.setOutput] = { Value: permissionSetArn };
    await expect(readPortalFoundationProjection(f.options)).rejects.toThrow(/permission.set/i);
    f.snapshots.OrgForgeAccessOwnershipStack.template.Outputs![f.setOutput] = { Value: { 'Fn::GetAtt': ['AdminSet', 'PermissionSetArn'] } };
    delete f.snapshots.OrgForgeAccessAssignmentsStack.physicalIds[f.logicalId];
    await expect(readPortalFoundationProjection(f.options)).rejects.toThrow(/assignment/i);
  });

  it('denies a matching assignment followed by incomplete/repeating pages, or a direct user assignment alone', async () => {
    const { options, tuple } = portalNativeFixture();
    for (const page of [undefined, { NextToken: 'repeated' }, { AccountAssignments: [], NextToken: 'repeated' }]) {
      const readAssignments = vi.fn().mockResolvedValueOnce({ AccountAssignments: [tuple], NextToken: 'repeated' }).mockResolvedValue(page);
      await expect(readPortalFoundationProjection({ ...options, readAssignments })).rejects.toThrow(/assignment readback/i);
    }
    await expect(readPortalFoundationProjection({ ...options, async readAssignments() { return { AccountAssignments: [{ ...tuple, PrincipalType: 'USER' }] }; } })).rejects.toThrow(/assignment readback/i);
  });

  it('denies a valid first-page match when a later row has a non-literal PrincipalType', async () => {
    const { options, tuple } = portalNativeFixture();
    for (const bad of [['USER'], { toString: () => 'USER' }]) {
      const readAssignments = vi.fn()
        .mockResolvedValueOnce({ AccountAssignments: [tuple], NextToken: 'next' })
        .mockResolvedValueOnce({ AccountAssignments: [{ ...tuple, PrincipalType: bad }] });
      await expect(readPortalFoundationProjection({ ...options, readAssignments })).rejects.toThrow(/assignment readback/i);
      expect(readAssignments).toHaveBeenCalledTimes(2);
    }
  });

  it('accepts a literal GROUP match on a later page after an unrelated literal USER', async () => {
    const { options, tuple } = portalNativeFixture();
    const readAssignments = vi.fn()
      .mockResolvedValueOnce({ AccountAssignments: [{ ...tuple, PrincipalType: 'USER', PrincipalId: '5e8559fe-1b20-41d5-9ea1-01423d838fc5' }], NextToken: 'later' })
      .mockResolvedValueOnce({ AccountAssignments: [tuple] });
    expect((await readPortalFoundationProjection({ ...options, readAssignments })).entitlement.groupId).toBe(groupId);
    expect(readAssignments).toHaveBeenCalledTimes(2);
  });

  it.each(['absent pending owner', 'present pending owner', 'owned with pending update'] as const)(
    'does not project a recorded ACTIVE project account with an %s', async (scenario) => {
      const f = portalNativeFixture();
      const stackName = 'OrgForgeProjectPaymentsStack';
      f.root.stacks[stackName] = {
        ...f.root.stacks[stackName], state: scenario === 'owned with pending update' ? 'owned' : 'pending',
        template: f.snapshots[stackName].template,
      };
      if (scenario === 'absent pending owner') delete f.snapshots[stackName];
      const readAccount = vi.fn(f.options.readAccount);
      await expect(readPortalFoundationProjection({ ...f.options, readAccount })).rejects.toThrow(/settled native ownership/i);
      expect(readAccount.mock.calls.flat()).not.toContain('666666666666');
    },
  );

  it('excludes a retired project association and never grants an overlapping pipeline scope', async () => {
    const f = portalNativeFixture();
    f.root.retirements = { '666666666666': { accountKey: 'project/payments/beta', state: 'closed', targets: {} } };
    f.config.projects[0].environments.beta!.enabled = false;
    const projection = await readPortalFoundationProjection(f.options);
    expect(projection.data.projects).toEqual([{ key: 'payments', name: 'payments', environments: [] }]);
    expect(validatePortalPipelineProjection(projection.data)).toEqual({ localProjectArns: [], crossAccountRoleArns: [] });
    expect(() => validatePortalPipelineProjection({ ...projection.data, projectPipelines: [{ projectKey: 'payments', arn: organizationPipelineArn }] })).toThrow(/overlap/i);
  });

  it('does not turn an apparently well-scoped external or local project target into a grant without a registry verifier', async () => {
    const { data } = await readPortalFoundationProjection(portalNativeFixture().options);
    const local = { projectKey: 'payments', arn: `arn:aws:codepipeline:${homeRegion}:${orgInfraAccountId}:PaymentsDeployment` };
    const external = { ...local, arn: local.arn.replace(orgInfraAccountId, '666666666666'), readRoleArn: 'arn:aws:iam::666666666666:role/PaymentsReader' };
    for (const target of [local, external]) expect(() => validatePortalPipelineProjection({ ...data, projectPipelines: [target] })).toThrow(/registration proof/i);
  });
});
