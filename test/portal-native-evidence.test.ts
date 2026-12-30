import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DescribeStacksCommand, GetTemplateCommand, ListStackResourcesCommand, ListStacksCommand,
  type ListStackResourcesOutput, type ListStacksOutput,
} from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, DescribeOrganizationCommand } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { describe, expect, it, vi } from 'vitest';
import { produceClosedPortalBindings, writeClosedPortalBindings, type PortalNativeClients } from '../lib/portal/native-evidence.js';
import { PORTAL_BASE_TEMPLATES, PORTAL_ZIP_PATHS, verifyPortalRelease } from '../lib/portal/release.js';
import type { OwnedStackSnapshot } from '../lib/inventory/types.js';
import { portalNativeFixture } from './fixtures/portal-native.js';

const revision = '0123456789abcdef0123456789abcdef01234567';
const coordinates = { installationId: 'org-forge:111111111111:o-example', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2' };
const expected = { ...coordinates, approvedRevision: revision, actualInputRevision: revision };
const managementAccountId = '111111111111';
const organizationArn = 'arn:aws:organizations::111111111111:organization/o-example';
const pipelineStack = 'OrganizationPipelineStack';
const secret = 'fixture-never-serialize-cookie-or-credential';

type CfnCommand = DescribeStacksCommand | ListStacksCommand | GetTemplateCommand | ListStackResourcesCommand;
type ResourceRows = NonNullable<ListStackResourcesOutput['StackResourceSummaries']>;
type StackRows = NonNullable<ListStacksOutput['StackSummaries']>;
type CfnPages = {
  stacks?: (token: string | undefined, rows: StackRows) => ListStacksOutput;
  resources?: (token: string | undefined, rows: ResourceRows) => ListStackResourcesOutput;
};

function fakeCfn(stacks: Record<string, OwnedStackSnapshot>, pages: CfnPages = {}) {
  return vi.fn(async (command: CfnCommand) => {
    const { input } = command;
    if (command instanceof ListStacksCommand) {
      const rows: StackRows = Object.values(stacks).map((s) => ({
        StackId: s.stackId, StackName: s.stackName, StackStatus: s.status as StackRows[number]['StackStatus'], CreationTime: new Date(0),
      }));
      if (pages.stacks) return pages.stacks(command.input.NextToken, rows);
      expect(command.input.NextToken).toBeUndefined();
      return { StackSummaries: rows };
    }
    const name = 'StackName' in input && input.StackName;
    const stack = Object.values(stacks).find((s) => name === s.stackId || name === s.stackName);
    if (!stack) throw Object.assign(new Error('stack does not exist'), { name: 'ValidationError' });
    if (command instanceof DescribeStacksCommand) return { Stacks: [{ StackId: stack.stackId, StackName: stack.stackName,
      StackStatus: stack.status, CreationTime: new Date(0),
      Outputs: Object.entries(stack.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
      Tags: Object.entries(stack.tags).map(([Key, Value]) => ({ Key, Value })),
    }] };
    expect(name).toBe(stack.stackId);
    if (command instanceof GetTemplateCommand) {
      expect(command.input.TemplateStage).toBe('Original');
      return { TemplateBody: JSON.stringify(stack.template) };
    }
    if (command instanceof ListStackResourcesCommand) {
      const rows: ResourceRows = Object.entries(stack.physicalIds).map(([LogicalResourceId, PhysicalResourceId]) => ({
        LogicalResourceId, PhysicalResourceId, ResourceType: stack.template.Resources[LogicalResourceId].Type,
        LastUpdatedTimestamp: new Date(0), ResourceStatus: 'UPDATE_COMPLETE',
      }));
      if (pages.resources) return pages.resources(command.input.NextToken, rows);
      expect(command.input.NextToken).toBeUndefined();
      return { StackResourceSummaries: rows };
    }
    throw new Error('unexpected CloudFormation command');
  });
}

function fixture(pages: { management?: CfnPages; orgInfra?: CfnPages } = {}) {
  const f = portalNativeFixture();
  f.config.portal = { enabled: true, allowedCountries: ['US'], hostname: 'approved-but-not-verified.example.com' };
  f.config.projects[0].repository = 'unverified-source';
  f.config.identity.permissions.diagnostics.enabled = true;
  f.config.projects[0].pipelineDiagnostics = { pipelines: [{ name: 'Unverified', stackName: 'UnverifiedStack' }] };
  f.snapshots.OrgForgeBootstrapStack.outputs.BrowserValues = secret;
  const state: { id: string; caller: string; orgArn: string; account?: { Id?: string; State?: string; Status?: string }; deny?: boolean } = {
    id: 'o-example', caller: managementAccountId, orgArn: organizationArn,
  };
  const sts = vi.fn(async (command: GetCallerIdentityCommand) => {
    expect(command).toBeInstanceOf(GetCallerIdentityCommand);
    return { Account: state.caller, Arn: `arn:aws:sts::${state.caller}:assumed-role/ManagementReader/session`, UserId: 'fixture:session' };
  });
  const orgs = vi.fn(async (command: DescribeOrganizationCommand | DescribeAccountCommand) => {
    if (command instanceof DescribeOrganizationCommand) return { Organization: {
      Id: state.id, MasterAccountId: managementAccountId, Arn: state.orgArn, MasterAccountEmail: 'management@example.com', FeatureSet: 'ALL',
    } };
    expect(command).toBeInstanceOf(DescribeAccountCommand);
    if (state.deny) throw new Error(secret);
    const id = command.input.AccountId;
    expect(['222222222222', '666666666666']).toContain(id);
    return { Account: { Id: id, State: 'ACTIVE', Email: 'internal@example.com', ...state.account } };
  });
  const managementCfn = fakeCfn(f.snapshots, pages.management);
  const orgInfraCfn = fakeCfn(f.member, pages.orgInfra);
  const clients = { managementSts: { send: sts }, organizations: { send: orgs }, managementCfn: { send: managementCfn }, orgInfraCfn: { send: orgInfraCfn } } as unknown as PortalNativeClients;
  const input = { config: f.config, approvedRevision: revision, actualInputRevision: revision };
  return { ...f, state, sts, orgs, managementCfn, orgInfraCfn, clients, input };
}

function releaseFixture() {
  const files = new Map<string, Uint8Array>([...Object.values(PORTAL_BASE_TEMPLATES), ...Object.values(PORTAL_ZIP_PATHS)].map((p) => [p, Buffer.from(p)]));
  const release = { ...coordinates, revision, version: 1, templates: PORTAL_BASE_TEMPLATES,
    artifacts: [...files].map(([path, bytes]) => ({ path, sha256: createHash('sha256').update(bytes).digest('hex') })) };
  return { release, read: vi.fn((p: string) => files.get(p)!) };
}

describe('read-only native evidence and closed binding artifact', () => {
  it('writes only the previous exact binding bytes and returns their fixed digest export', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'portal-bindings-test-'));
    try {
      const output = join(root, 'bindings');
      const result = await writeClosedPortalBindings(f.input, f.clients, output);
      const file = readFileSync(join(output, 'bindings.json'));
      expect(readdirSync(output)).toEqual(['bindings.json']);
      expect(file).toEqual(await produceClosedPortalBindings(f.input, f.clients));
      expect(result).toEqual({ name: 'ORG_FORGE_PORTAL_BINDINGS_SHA256', value: createHash('sha256').update(file).digest('hex') });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('does not return a digest or create an artifact on evidence failure', async () => {
    const f = fixture();
    f.state.deny = true;
    const root = mkdtempSync(join(tmpdir(), 'portal-bindings-test-'));
    try {
      const output = join(root, 'bindings');
      await expect(writeClosedPortalBindings(f.input, f.clients, output)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
      expect(existsSync(output)).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('never reads or relabels a previous output as the current binding', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'portal-bindings-test-'));
    try {
      const existing = join(root, 'existing');
      mkdirSync(existing);
      writeFileSync(join(existing, 'bindings.json'), 'old binding');
      const link = join(root, 'link');
      symlinkSync(existing, link);
      for (const output of [existing, link]) {
        await expect(writeClosedPortalBindings(f.input, f.clients, output)).rejects.toThrow(/^portal bindings artifact write failed$/);
      }
      expect(readFileSync(join(existing, 'bindings.json'), 'utf8')).toBe('old binding');
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('serializes only verified foundation data for the exact source revision, with no app/runtime or browser proof', async () => {
    const f = fixture();
    const bytes = await produceClosedPortalBindings(f.input, f.clients);
    const serialized = Buffer.from(bytes).toString('utf8');
    const binding = JSON.parse(serialized);
    expect(binding).toEqual({ ...coordinates, revision, version: 1, mode: 'closed', ownedStacks: {}, data: {
      orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', version: 1, managementAccountId,
      organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
      projects: [{ key: 'payments', name: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }], projectPipelines: [],
    } });
    expect(serialized).not.toMatch(/example\.com|credential|unverified|identityCenter|issuer|entitlement|sourceAccountId/i);
    expect(f.orgInfraCfn.mock.calls.filter(([c]) => c instanceof DescribeStacksCommand).map(([c]) => c.input)).toEqual([{ StackName: pipelineStack }]);
    const { release, read } = releaseFixture();
    expect(verifyPortalRelease(release, binding, expected, read)).toEqual(binding);
  });

  it('uses the exact native pipeline identity when it is on a later resource page', async () => {
    const f = fixture({ orgInfra: { resources(token, rows) {
      if (token === undefined) return { StackResourceSummaries: rows.filter((row) => row.LogicalResourceId === 'PipelineRole'), NextToken: 'page-2' };
      expect(token).toBe('page-2');
      return { StackResourceSummaries: rows.filter((row) => row.LogicalResourceId === 'Pipeline') };
    } } });
    const stack = f.member[pipelineStack];
    stack.template.Resources.PipelineRole = { Type: 'AWS::IAM::Role' };
    stack.physicalIds.PipelineRole = 'FixturePipelineRole';
    const bytes = await produceClosedPortalBindings(f.input, f.clients);
    const { release, read } = releaseFixture();
    expect(verifyPortalRelease(release, JSON.parse(Buffer.from(bytes).toString('utf8')), expected, read).data.organizationPipelineArn)
      .toBe('arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline');
    expect(f.orgInfraCfn.mock.calls.flatMap(([c]) => c instanceof ListStackResourcesCommand ? [c.input] : [])).toEqual([
      { StackName: stack.stackId }, { StackName: stack.stackId, NextToken: 'page-2' },
    ]);
  });

  it('denies unexpected installation-owned inventory found only on a later stack page', async () => {
    const extraName = 'OrgForgeUnregisteredStack';
    const f = fixture({ management: { stacks(token, rows) {
      if (token === undefined) return { StackSummaries: rows.filter((row) => row.StackName !== extraName), NextToken: 'page-2' };
      expect(token).toBe('page-2');
      return { StackSummaries: rows.filter((row) => row.StackName === extraName) };
    } } });
    const extraId = `arn:aws:cloudformation:us-west-2:111111111111:stack/${extraName}/af93d574-5b90-46ba-ac2e-0d2d5e5fc467`;
    f.snapshots[extraName] = { ...f.snapshots.OrgForgeBootstrapStack, stackName: extraName, stackId: extraId };
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
    expect(f.managementCfn.mock.calls.map(([c]) => c.input)).toContainEqual({ StackName: extraId });
    expect(f.orgInfraCfn).not.toHaveBeenCalled();
  });

  it.each(['repeated token', 'failed page', 'missing pipeline physical ID'] as const)(
    'denies incomplete pipeline resource evidence: %s', async (failure) => {
      let followupReads = 0;
      const f = fixture({ orgInfra: { resources(token, rows) {
        if (token === undefined) return {
          StackResourceSummaries: failure === 'missing pipeline physical ID' ? [] : rows, NextToken: secret,
        };
        expect(token).toBe(secret);
        expect(++followupReads).toBe(1); // Bound the fake even if repeat detection regresses.
        if (failure === 'failed page') throw new Error(secret);
        if (failure === 'repeated token') return { StackResourceSummaries: [], NextToken: secret };
        return { StackResourceSummaries: rows.map((row) => ({ ...row, PhysicalResourceId: undefined })) };
      } } });
      const { stackId } = f.member[pipelineStack];
      await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
      expect(f.orgInfraCfn.mock.calls.flatMap(([c]) => c instanceof ListStackResourcesCommand ? [c.input] : [])).toEqual([
        { StackName: stackId }, { StackName: stackId, NextToken: secret },
      ]);
      expect(f.orgs.mock.calls.some(([c]) => c instanceof DescribeAccountCommand)).toBe(false);
    },
  );

  it.each(['repeated token', 'failed page'] as const)('does not accept the first management list page after a %s', async (failure) => {
    let followupReads = 0;
    const f = fixture({ management: { stacks(token, rows) {
      if (token === undefined) return { StackSummaries: rows, NextToken: secret };
      expect(token).toBe(secret);
      expect(++followupReads).toBe(1);
      if (failure === 'failed page') throw new Error(secret);
      return { StackSummaries: [], NextToken: secret };
    } } });
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
    expect(f.managementCfn.mock.calls.flatMap(([c]) => c instanceof ListStacksCommand ? [c.input] : [])).toEqual([{}, { NextToken: secret }]);
    expect(f.orgInfraCfn).not.toHaveBeenCalled();
  });

  it.each([
    { approvedRevision: 'main', actualInputRevision: 'main' }, { actualInputRevision: 'f'.repeat(40) },
    { installationId: coordinates.installationId }, { mode: 'active', entitlement: { effective: true } },
    { saml: { session: secret } },
  ])('rejects unbound revision or raw evidence before SDK reads (%#)', async (invalid) => {
    const f = fixture();
    await expect(produceClosedPortalBindings({ ...f.input, ...invalid }, f.clients)).rejects.toThrow(/invalid.*input|revision/i);
    expect(f.sts).not.toHaveBeenCalled();
    expect(f.orgs).not.toHaveBeenCalled();
  });

  it('does not read a disabled portal', async () => {
    const f = fixture();
    f.config.portal = { enabled: false };
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/disabled/i);
    expect(f.sts).not.toHaveBeenCalled();
  });

  it.each([
    { caller: '444444444444' }, { orgArn: 'arn:aws:organizations::111111111111:organization/o-other' }, { id: 'o-other', orgArn: 'arn:aws:organizations::111111111111:organization/o-other' },
  ])('rejects a non-management caller, inconsistent organization, or foreign inventory (%#)', async (invalid) => {
    const f = fixture();
    Object.assign(f.state, invalid);
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/native.*evidence/i);
    expect(f.orgInfraCfn).not.toHaveBeenCalled();
  });

  it.each(['foreign ARN', 'unregistered', 'different physical ID'] as const)('does not infer organization pipeline ownership from its name: %s', async (scenario) => {
    const f = fixture();
    if (scenario === 'foreign ARN') f.member[pipelineStack].stackId = f.member[pipelineStack].stackId.replace('222222222222', '444444444444');
    if (scenario === 'unregistered') delete f.root.targetStates![`member/222222222222/us-west-2/${pipelineStack}`];
    if (scenario === 'different physical ID') f.member[pipelineStack].physicalIds.Pipeline = 'SameNameLookalike';
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/native.*evidence/i);
  });

  it.each([
    { Id: '444444444444', State: 'ACTIVE' }, { State: 'SUSPENDED', Status: 'ACTIVE' }, { State: undefined, Status: 'ACTIVE' },
  ])('does not substitute a different account or legacy status for exact current state (%#)', async (account) => {
    const f = fixture();
    f.state.account = account;
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/native.*evidence/i);
  });

  it('does not leak failed service payloads', async () => {
    const f = fixture();
    f.state.deny = true;
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
  });

  it('does not project disabled retired environments or permit re-enabling them', async () => {
    const f = fixture();
    f.root.retirements = { '666666666666': { accountKey: 'project/payments/beta', state: 'closed', targets: {} } };
    await expect(produceClosedPortalBindings(f.input, f.clients)).rejects.toThrow(/native.*evidence/i);
    f.config.projects[0].environments.beta!.enabled = false;
    const result = JSON.parse(Buffer.from(await produceClosedPortalBindings(f.input, f.clients)).toString('utf8'));
    expect(result.data.projects).toEqual([{ key: 'payments', name: 'payments', environments: [] }]);
    expect(f.orgs.mock.calls.flatMap(([command]) => command instanceof DescribeAccountCommand ? [command.input.AccountId] : [])).not.toContain('666666666666');
  });

  it('checks the produced binding revision and denies unverified extensions and foreign/overlapping data before reading any bundle bytes', async () => {
    const f = fixture();
    const binding = JSON.parse(Buffer.from(await produceClosedPortalBindings(f.input, f.clients)).toString('utf8'));
    const { release, read } = releaseFixture();
    for (const invalid of [
      { ...binding, revision: 'f'.repeat(40) }, { ...binding, mode: 'active' }, { ...binding, entitlement: { effective: true } },
      { ...binding, saml: { issuer: 'https://example.com' } }, { ...binding, ownedStacks: { origin: secret } },
      ...[
        { managementAccountId: '333333333333' }, { orgInfraAccountId: '333333333333' }, { homeRegion: 'eu-west-1' },
        { organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:UnverifiedPipeline' },
        { projectPipelines: [{ projectKey: 'payments', arn: binding.data.organizationPipelineArn }] },
        { projectPipelines: [{ projectKey: 'payments', arn: 'arn:aws:codepipeline:us-west-2:222222222222:UnverifiedPipeline' }] },
        { projects: [{ ...binding.data.projects[0], sourceAccountId: '333333333333' }] },
        { projects: [{ ...binding.data.projects[0], email: 'internal@example.com' }] },
        { projects: [...binding.data.projects, ...binding.data.projects] },
        { projects: [{ ...binding.data.projects[0], environments: [{ key: 'beta', accountId: managementAccountId }] }] },
      ].map((fields) => ({ ...binding, data: { ...binding.data, ...fields } })),
    ]) expect(() => verifyPortalRelease(release, invalid, expected, read)).toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
