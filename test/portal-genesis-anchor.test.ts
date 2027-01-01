import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { StackResourceDetail } from '@aws-sdk/client-cloudformation';
import { DescribeOrganizationCommand } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { ensureManagementStack } from '../lib/bootstrap/ensure-management-stack.js';
import { createNativeCfnClient } from '../lib/bootstrap/native-cfn-client.js';
import { readOrganizationRoot, runPreflight } from '../lib/bootstrap/preflight.js';
import { createManagementPreparationClients, prepareManagement, prepareManagementStackHandoff } from '../lib/bootstrap/prepare-management.js';
import { readPortalGenesisAnchor } from '../lib/portal/genesis-anchor.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { manifestTemplate } from '../lib/inventory/manifest.js';
import { parseInventoryManifest } from '../lib/inventory/types.js';
import configInput from './fixtures/config.js';
import { rootTemplate } from './fixtures/rendering.js';
import { applicationsOuId, baseline, createdOrganization, genesisNative, installation, managementPreparationNative, revisionKey,
  rootStackId, rootStackName } from './fixtures/genesis-native.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const synthDir = mkdtempSync(join(tmpdir(), 'org-forge-genesis-')); dirs.push(synthDir);
  const fresh = rootTemplate();
  writeFileSync(join(synthDir, `${rootStackName}.template.json`), JSON.stringify(fresh));
  const native = genesisNative();
  const { state } = native;
  const deps = { cfn: createNativeCfnClient(native.cfn, { async waitFor() {} }),
    synthDir, run: async () => ({ stdout: '', exitCode: 0 }) };
  const config = validateOrganizationConfig(configInput);
  const run = (fact?: typeof createdOrganization) => ensureManagementStack(deps,
    { config, rootId: createdOrganization.rootId, installation, createdOrganization: fact });
  const read = (scope = { installation, rootStackId }) => readPortalGenesisAnchor(scope, { cfn: native.cfn, organizations: native.organizations });
  return { fresh, config, deps, state, run, read };
}

function bootstrapHandoffFixture() {
  const f = fixture();
  const { orgs, sts, commands } = managementPreparationNative();
  let identityCenterReady = true;
  const readOrganization = async () => (await orgs.send(new DescribeOrganizationCommand({}))).Organization;
  return { ...f, commands, setIdentityCenterReady: (ready: boolean) => { identityCenterReady = ready; },
    async bootstrap() {
      const preparation = await prepareManagement(createManagementPreparationClients({ orgs, sts }), { allowCreateOrganization: true });
      const preflight = await runPreflight(configInput, {
        sts: { async getCallerIdentity() { return { Account: (await sts.send(new GetCallerIdentityCommand({}))).Account! }; } },
        orgs: { async describeOrganization() {
          const org = await readOrganization();
          return { FeatureSet: org?.FeatureSet ?? '', ManagementAccountId: org?.MasterAccountId ?? '' };
        }, listRoots: () => readOrganizationRoot(orgs), async listDelegatedAdministrators() { return []; } },
        sso: { async listInstances() { return identityCenterReady ? [{ InstanceArn: 'arn:aws:sso:::instance/ssoins-0123456789abcdef' }] : []; } },
      }, { mode: 'bootstrap' });
      const handoff = await prepareManagementStackHandoff({ preparation, preflight, hasExistingInventory: false,
        installation: { organizationName: f.config.organizationName, homeRegion: f.config.homeRegion }, readOrganization });
      if (handoff.status === 'awaiting-prerequisites') return handoff;
      return ensureManagementStack(f.deps, { config: f.config, ...handoff.stack });
    },
  };
}

test('Organizations CREATE plus settled preflight hands real fresh eligibility to the native management CREATE', async () => {
  const f = bootstrapHandoffFixture();
  await expect(f.bootstrap()).resolves.toMatchObject({ accountIds: { orgInfra: '222222222222' } });
  expect(f.commands.map(c => c.name)).toEqual(['DescribeOrganizationCommand', 'CreateOrganizationCommand', 'DescribeOrganizationCommand',
    'DescribeOrganizationCommand', 'ListRootsCommand', 'DescribeOrganizationCommand']);
  expect(f.state.operations).toEqual(['CREATE']);
  expect(f.state.applied?.Metadata?.OrgForgeInventory).toHaveProperty('portalBaseline', baseline);
  await expect(f.read()).resolves.toMatchObject({ rootStackId });
});

test('Organizations CREATE stopped by an Identity Center prerequisite cannot issue a marker on bootstrap resume', async () => {
  const f = bootstrapHandoffFixture();
  f.setIdentityCenterReady(false);
  await expect(f.bootstrap()).resolves.toMatchObject({ status: 'awaiting-prerequisites', pending: [expect.stringContaining('Identity Center')] });
  expect(f.state.commands).toEqual([]);
  expect(f.commands.map(c => c.name)).toEqual(['DescribeOrganizationCommand', 'CreateOrganizationCommand', 'DescribeOrganizationCommand',
    'DescribeOrganizationCommand', 'ListRootsCommand']);

  f.setIdentityCenterReady(true);
  await expect(f.bootstrap()).resolves.toMatchObject({ accountIds: { orgInfra: '222222222222' } });
  expect(f.commands.filter(c => c.name === 'CreateOrganizationCommand')).toEqual([
    { name: 'CreateOrganizationCommand', input: { FeatureSet: 'ALL' } },
  ]);
  expect(f.state.operations).toEqual(['CREATE']);
  expect(f.state.applied?.Metadata?.OrgForgeInventory).not.toHaveProperty('portalBaseline');
  expect(f.state.executeToken).toBeUndefined();
  await expect(f.read()).rejects.toThrow(/portal genesis anchor: native evidence unavailable/);
});

test('default-off verified CREATE changes only root metadata and the existing OU revision; never IAM, resources, outputs or actions', async () => {
  const f = fixture(); const unmarked = fixture();
  expect(f.config.portal.enabled).toBe(false);
  await f.run(createdOrganization);
  await unmarked.run();
  expect(f.state.operations).toEqual(['CREATE']);
  expect(unmarked.state.applied?.Metadata?.OrgForgeInventory).not.toHaveProperty('portalBaseline');
  expect(f.state.applied?.Metadata?.OrgForgeInventory).toHaveProperty('portalBaseline', baseline);
  const stripRevision = (template: typeof f.fresh) => {
    const t = structuredClone(template); delete t.Metadata;
    const tags = t.Resources.ApplicationsOU.Properties!.Tags as { Key: string }[];
    t.Resources.ApplicationsOU.Properties!.Tags = tags.filter(({ Key }) => Key !== revisionKey);
    return t;
  };
  expect(stripRevision(f.state.applied!)).toEqual(stripRevision(unmarked.state.applied!));
  expect(f.state.commands.find(c => c.name === 'ExecuteChangeSetCommand')?.input).toEqual({ StackName: rootStackId,
    ChangeSetName: expect.stringMatching(/^arn:aws:cloudformation:us-west-2:111111111111:changeSet\/org-forge-[a-f0-9-]+\/12345678-1234-1234-1234-0123456789ab$/),
    ClientRequestToken: expect.stringMatching(/^org-forge-genesis-v1-[a-f0-9]{64}$/) });
  expect(new Set(f.state.commands.map(c => c.name))).toEqual(new Set(unmarked.state.commands.map(c => c.name).concat('GetTemplateCommand')));
  expect(f.state.protected).toBe(true);
});

test.each(['foreign-coordinates', 'foreign-change-set', 'missing-readback', 'duplicate-readback', 'protection-no-effect'])('marked CREATE fails closed for %s', async (mode) => {
  const f = fixture();
  if (mode === 'foreign-change-set') f.state.changeSetStackId = rootStackId.replace('111111111111', '000000000000');
  if (mode === 'missing-readback') f.state.getTemplateWorks = false;
  if (mode === 'duplicate-readback') f.state.duplicateStackAfterCreate = true;
  if (mode === 'protection-no-effect') f.state.protectionWorks = false;
  await expect(f.run(mode === 'foreign-coordinates' ? { ...createdOrganization, organizationId: 'o-other' } : createdOrganization)).rejects.toThrow();
  expect(f.state.live).toBe(!mode.startsWith('foreign-'));
});

test('a normal bootstrap rerun preserves the marker, original event identity and anchor', async () => {
  const f = fixture();
  await f.run(createdOrganization);
  const anchor = await f.read();
  f.state.status = 'UPDATE_COMPLETE';
  await f.run();
  expect(f.state.operations).toEqual(['CREATE', 'UPDATE']);
  expect(await f.read()).toEqual(anchor);
});

test('resume never retrofits a legacy root even if given a creation fact', async () => {
  const f = fixture();
  await f.run(); f.state.status = 'UPDATE_COMPLETE';
  await f.run(createdOrganization);
  expect(f.state.operations).toEqual(['CREATE', 'UPDATE']);
  expect(f.state.applied?.Metadata?.OrgForgeInventory).not.toHaveProperty('portalBaseline');
  expect(f.state.executeToken).toBeUndefined();
});

test('the exact protected native root yields a stable frozen anchor after CREATE and a later inventory promotion', async () => {
  const f = fixture();
  await f.run(createdOrganization);
  f.state.commands.length = 0;
  const anchor = await f.read();
  expect(Object.isFrozen(anchor)).toBe(true);
  expect(anchor).toEqual({ version: 1, rootStackId, installationId: installation.installationId,
    evidenceId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const m = parseInventoryManifest(f.state.applied!.Metadata!.OrgForgeInventory);
  m.accounts['foundation/org-infra'].accountId = '222222222222';
  f.state.applied = manifestTemplate(f.state.applied!, m);
  f.state.status = 'UPDATE_COMPLETE';
  expect(await f.read()).toEqual(anchor);
  const reads = f.state.commands;
  expect(reads.filter(x => ['DescribeStacksCommand', 'ListStackResourcesCommand', 'DescribeStackEventsCommand', 'GetTemplateCommand'].includes(x.name)))
    .toEqual(expect.arrayContaining([expect.objectContaining({ name: 'GetTemplateCommand', input: { StackName: rootStackId, TemplateStage: 'Original' } }),
      { name: 'DescribeStackEventsCommand', input: { StackName: rootStackId, NextToken: 'older' } }]));
  expect(reads.every(x => x.name === 'DescribeOrganizationalUnitCommand' || x.name === 'ListTagsForResourceCommand' ||
    (x.input as { StackName?: string }).StackName === rootStackId)).toBe(true);
  expect(reads).not.toContainEqual(expect.objectContaining({ name: 'ListStacksCommand' }));
});

test.each([['CREATE_COMPLETE'], ['UPDATE_COMPLETE']] as const)('the exact Applications OU %s is read by root ARN and logical ID', async (status) => {
  const f = fixture();
  await f.run(createdOrganization);
  f.state.describeOuResource = detail => ({ ...detail, ResourceStatus: status });
  await expect(f.read()).resolves.toMatchObject({ rootStackId });
  expect(f.state.commands.filter(x => x.name === 'DescribeStackResourceCommand')).toEqual([
    { name: 'DescribeStackResourceCommand', input: { StackName: rootStackId, LogicalResourceId: 'ApplicationsOU' } },
  ]);
});

test.each<[string, Partial<StackResourceDetail> | null]>([
  ['wrong type', { ResourceType: 'AWS::Organizations::Account' }],
  ['wrong physical ID', { PhysicalResourceId: 'ou-example-abcd9876' }],
  ['wrong logical ID', { LogicalResourceId: 'InfrastructureOU' }],
  ['wrong stack ARN', { StackId: rootStackId.replace('0123456789ab', '1123456789ab') }],
  ['wrong stack name', { StackName: 'OtherStack' }],
  ['deleted', { ResourceStatus: 'DELETE_COMPLETE' }],
  ['failed CREATE', { ResourceStatus: 'CREATE_FAILED' }],
  ['failed UPDATE', { ResourceStatus: 'UPDATE_FAILED' }],
  ['in progress', { ResourceStatus: 'UPDATE_IN_PROGRESS' }],
  ['missing status', { ResourceStatus: undefined }],
  ['missing detail', null],
])('a valid template, output and physical inventory mapping cannot mask exact OU evidence that is %s', async (_name, override) => {
  const f = fixture();
  await f.run(createdOrganization);
  f.state.describeOuResource = detail => override === null ? undefined : { ...detail, ...override };
  await expect(f.read()).rejects.toThrow(/portal genesis anchor: native evidence unavailable/);
});

test.each(['legacy', 'not-installed', 'foreign-arn', 'foreign-owner', 'unprotected', 'unreadable', 'not-terminal', 'bad-marker',
  'live-revision', 'template-revision', 'ou-output', 'history-empty', 'history-missing-older', 'history-repeated',
  'history-wrong-token', 'history-wrong-ou-revision', 'history-update-not-create', 'forged-current-marker', 'readback-raced'])(
  'genesis evidence is denied for %s', async (mode) => {
    const f = fixture();
    if (mode !== 'not-installed') await f.run(['legacy', 'forged-current-marker'].includes(mode) ? undefined : createdOrganization);
    f.state.commands.length = 0;
    if (mode === 'foreign-arn') f.state.stackId = rootStackId.replace('0123456789ab', '1123456789ab');
    if (mode === 'foreign-owner') f.state.owner = 'org-forge:111111111111:o-other';
    if (mode === 'unprotected') f.state.protected = false;
    if (mode === 'unreadable') f.state.getTemplateWorks = false;
    if (mode === 'not-terminal') f.state.status = 'UPDATE_ROLLBACK_COMPLETE';
    if (mode === 'bad-marker') f.state.applied!.Metadata!.OrgForgeInventory = {
      ...parseInventoryManifest(f.state.applied!.Metadata!.OrgForgeInventory), portalBaseline: { ...baseline, installed: false },
    };
    if (mode === 'live-revision') f.state.liveRevision = 'a'.repeat(64);
    if (mode === 'template-revision') f.state.applied!.Resources.ApplicationsOU.Properties!.Tags = [{ Key: revisionKey, Value: 'b'.repeat(64) }];
    if (mode === 'ou-output') f.state.outputsOuId = applicationsOuId.replace('abcd', 'bbbb');
    if (mode === 'history-empty') f.state.eventOverride = () => [];
    if (mode === 'history-missing-older') f.state.eventOverride = rows => rows.slice(0, 1);
    if (mode === 'history-repeated') f.state.repeatEventsToken = true;
    if (mode === 'history-wrong-token') f.state.eventOverride = rows => rows.map(row => ({ ...row, ClientRequestToken: 'other-create' }));
    if (mode === 'history-wrong-ou-revision') f.state.eventOverride = rows => rows.map(row => ({ ...row, ResourceProperties: '{}' }));
    if (mode === 'history-update-not-create') f.state.eventOverride = rows => rows.map(row => ({ ...row, ResourceStatus: 'UPDATE_COMPLETE' }));
    if (mode === 'forged-current-marker') {
      const valid = fixture(); await valid.run(createdOrganization);
      f.state.applied = valid.state.applied; f.state.status = 'UPDATE_COMPLETE';
    }
    if (mode === 'readback-raced') f.state.changedOnRead = true;
    await expect(f.read()).rejects.toThrow(/portal genesis anchor: native evidence unavailable/);
    expect(f.state.commands.every(x => /^(Describe|Get|List)/.test(x.name))).toBe(true);
  });

test('invalid independent installation or root coordinate is rejected before native reads', async () => {
  const f = fixture();
  await expect(f.read({ installation, rootStackId: rootStackName })).rejects.toThrow(/portal genesis anchor: native evidence unavailable/);
  await expect(f.read({ installation: { ...installation, installationId: 'arbitrary' }, rootStackId })).rejects.toThrow(/portal genesis anchor: native evidence unavailable/);
  expect(f.state.commands).toEqual([]);
});
