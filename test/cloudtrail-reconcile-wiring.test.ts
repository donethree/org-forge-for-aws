import { App } from 'aws-cdk-lib';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { IAMClient, type Role } from '@aws-sdk/client-iam';
import { IdentitystoreClient } from '@aws-sdk/client-identitystore';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { S3Client } from '@aws-sdk/client-s3';
import { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { STSClient } from '@aws-sdk/client-sts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runPhase2Command } from '../bin/phase2.js';
import { runReconcileFoundationCommand } from '../bin/reconcile-foundation.js';
import { runReconcileProjectAccessCommand } from '../bin/reconcile-project-access.js';
import starter from '../config/organization.config.example.js';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, groupOutputKey, permissionSetOutputKey } from '../lib/access/permission-set-outputs.js';
import { managementPermissionStatements } from '../lib/bootstrap/deployment-permissions.js';
import { renderArchiveTemplate, renderTrailTemplate } from '../lib/cloudtrail/templates.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import { manifestTemplate, templateFingerprint } from '../lib/inventory/manifest.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { ROOT_INVENTORY_STACK, parseInventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../lib/inventory/types.js';
import type { DeployTemplateInput } from '../lib/pipeline/deploy-topology.js';
import { nativeContext } from './fixtures/native-context.js';

const fakes = vi.hoisted(() => ({ config: undefined as unknown, generated: undefined as unknown,
  load: vi.fn(), phase2: vi.fn(), deploy: vi.fn(), write: vi.fn(), publish: vi.fn() }));
vi.mock('../lib/config/load-organization-config.js', () => ({ loadOrganizationConfig: async () => fakes.config }));
vi.mock('../config/organization.generated.js', () => ({ get default() { return fakes.generated; } }));
vi.mock('node:fs', async (original) => ({ ...await original<typeof import('node:fs')>(), writeFileSync: fakes.write }));
vi.mock('../lib/inventory/live-reader.js', () => ({ loadLiveInventory: fakes.load }));
vi.mock('../lib/pipeline/phase2.js', () => ({ runPhase2: fakes.phase2 }));
vi.mock('../lib/pipeline/deploy-topology.js', () => ({ deployTemplate: fakes.deploy }));
vi.mock('../lib/project-access/invocation.js', () => ({ runProjectAccessFromHandoff: fakes.publish }));
vi.mock('../lib/bootstrap/credentials.js', async (original) => {
  let provider = 0;
  return {
    ...await original<typeof import('../lib/bootstrap/credentials.js')>(),
    createCredentialProvider: (chain: { roles: { roleArn: string }[] }) => {
      const sessionToken = `fixture-provider-${++provider}`;
      return async () => ({ accessKeyId: chain.roles.at(-1)?.roleArn.split(':')[4] ?? 'fixture-base', secretAccessKey: 'fixture', sessionToken });
    },
  };
});

const revision = 'a'.repeat(40);
const management = '111111111111';
const infra = '222222222222';
const region = 'us-west-2';
const organizationId = 'o-abcdefghij';
const installationId = `org-forge:${management}:${organizationId}`;
const env = { ORG_FORGE_ACCESS_REVISION: revision, CODEBUILD_RESOLVED_SOURCE_VERSION: revision,
  ORG_FORGE_ORGANIZATION_NAME: 'example-org', ORG_FORGE_MANAGEMENT_ACCOUNT_ID: management,
  ORG_FORGE_PIPELINE_BINDING: JSON.stringify({ version: 1, installationId, managementAccountId: management, orgInfraAccountId: infra,
    homeRegion: region, repositoryName: 'organization' }) };
const target = { partition: 'aws', organizationId, managementAccountId: management, orgInfraAccountId: infra, homeRegion: region };
const archiveName = 'OrgForgeCloudTrailArchiveStack';
const trailName = 'OrgForgeCloudTrailStack';
const bucket = 'org-forge-cloudtrail-222222222222-us-west-2';
const trailArn = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail';
const serviceRole: Role = { RoleName: 'AWSServiceRoleForCloudTrail', Path: '/aws-service-role/cloudtrail.amazonaws.com/',
  Arn: 'arn:aws:iam::111111111111:role/aws-service-role/cloudtrail.amazonaws.com/AWSServiceRoleForCloudTrail',
  RoleId: 'AROAFIXTURESERVICEROLE', CreateDate: new Date('2026-12-18T12:00:00.000Z') };
const instance = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const set = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';
const store = 'd-1234567890';
const group = 'd8afedb5-b7d8-4d00-a344-ba2f393853ed';

let exitHooks: (() => void)[];
beforeEach(() => {
  vi.resetAllMocks();
  exitHooks = [];
  const once = process.once;
  vi.spyOn(process, 'once').mockImplementation((event, listener) => {
    if (event !== 'exit') return once.call(process, event, listener);
    exitHooks.push(() => listener(0));
    return process;
  });
  vi.spyOn(App.prototype, 'synth').mockReturnValue({ getStackArtifact: () => ({ template: {} }) } as never);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  exitHooks.forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

function fixture(options: { admin?: 'bound' | 'wrong-account' | 'extra-assignment' | 'unreadable-primary';
  memberCaller?: string; empty?: boolean; logging?: boolean } = {}) {
  const { admin = 'bound', memberCaller = infra, empty = false, logging = true } = options;
  const events: string[] = [];
  const writes: DeployTemplateInput[] = [];
  const { config, context: { inventory, generated } } = nativeContext(true);
  const raw = { ...config, audit: { cloudTrail: { ...starter.audit.cloudTrail, enabled: Boolean(starter.audit.cloudTrail.enabled) } } };
  fakes.config = raw;
  fakes.generated = generated;
  function stack(name: string, account: string, fields: Pick<OwnedStackSnapshot, 'template' | 'outputs' | 'physicalIds'>): OwnedStackSnapshot {
    return { stackName: name, stackId: `arn:aws:cloudformation:${region}:${account}:stack/${name}/fixture`,
      status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': installationId }, ...fields };
  }
  const owner = stack(MGMT_OWNERSHIP_STACK, management, {
    template: { Resources: { Admin: { Type: 'AWS::SSO::PermissionSet', Properties: { Name: 'OrganizationAdmin', InstanceArn: instance } } },
      Outputs: { [permissionSetOutputKey('OrganizationAdmin')]: { Value: { 'Fn::GetAtt': ['Admin', 'PermissionSetArn'] } } } },
    physicalIds: { Admin: set }, outputs: { [permissionSetOutputKey('OrganizationAdmin')]: set },
  });
  const groups = stack(DELEGATED_ACCESS_STACK, infra, {
    template: { Resources: { Admins: { Type: 'AWS::IdentityStore::Group', Properties: { DisplayName: 'OrgAdmins', IdentityStoreId: store } } },
      Outputs: { [groupOutputKey('OrgAdmins')]: { Value: { 'Fn::GetAtt': ['Admins', 'GroupId'] } } } },
    physicalIds: { Admins: group }, outputs: { [groupOutputKey('OrgAdmins')]: group },
  });
  const archive = stack(archiveName, infra, { template: renderArchiveTemplate({ ...target, ...(admin === 'bound' ? { identityCenterRegion: region } : {}) }, 180),
    outputs: { BucketName: bucket }, physicalIds: { AuditBucket: bucket, AuditBucketPolicy: bucket } });
  const trail = stack(trailName, management, { template: renderTrailTemplate(target),
    outputs: { TrailArn: trailArn }, physicalIds: { OrganizationTrail: 'OrgForgeOrganizationTrail' } });
  const entry = (s: OwnedStackSnapshot, accountId: string, physicalId: string) => ({ state: 'owned' as const, accountId, region, physicalId,
    stackId: s.stackId, createChangeSetId: `arn:aws:cloudformation:${region}:${accountId}:changeSet/org-forge-create/fixture`,
    revision, templateFingerprint: templateFingerprint(s.template), lastApplyStartedAt: '2026-12-18T12:00:00.000Z' });
  const root = inventory.stacks[ROOT_INVENTORY_STACK];
  for (const snapshot of Object.values(inventory.stacks)) snapshot.tags['org-forge:installation'] = installationId;
  delete root.template.Metadata?.OrgForgeInventory;
  const groupTarget = { key: `member/${infra}/${region}/${DELEGATED_ACCESS_STACK}`, kind: 'member', accountId: infra, region,
    stackName: DELEGATED_ACCESS_STACK, action: 'deploy', purpose: 'identity-resources', updateOwner: 'foundation' } as const;
  root.template = manifestTemplate(root.template, { ...inventory.manifest, installation: { ...inventory.manifest.installation, installationId, organizationId },
    stacks: { ...inventory.manifest.stacks, [MGMT_OWNERSHIP_STACK]: { state: 'owned', accountKeys: [] } },
    targets: [groupTarget], targetStates: { [groupTarget.key]: { state: 'owned' } },
    ...(empty ? {} : { cloudTrail: { archive: entry(archive, infra, bucket), trail: entry(trail, management, 'OrgForgeOrganizationTrail') } }) });
  const current = () => structuredClone({ ...inventory, manifest: parseInventoryManifest(root.template.Metadata?.OrgForgeInventory),
    stacks: { ...inventory.stacks, [MGMT_OWNERSHIP_STACK]: owner } } satisfies InventorySnapshot);
  fakes.load.mockImplementation(async () => current());
  fakes.publish.mockImplementation(async ({ revision: actual, handoffPath }) => {
    expect(actual).toBe(revision);
    expect(fakes.write.mock.calls.some(([path]) => path === handoffPath)).toBe(true);
    events.push('publish');
  });
  fakes.phase2.mockImplementation(async (deps: { publishVerifiedContext?: (context: unknown) => Promise<void> }) => {
    events.push('ready');
    if (deps.publishVerifiedContext) {
      const inventory = current();
      await deps.publishVerifiedContext({ version: 1, inventory, active: selectActiveAccounts(config, inventory),
        generated: generatedFromInventory({ config, inventory, identityCenter: generated.identityCenter }) });
      events.push('handoff');
    }
    return generated;
  });
  let editNative: 'prepare-archive' | 'before-root-execute' | undefined;
  let changeRootAccountResource = false;
  let skipRootApply = false;
  fakes.deploy.mockImplementation(async (_client, input: DeployTemplateInput) => {
    writes.push(input);
    if (editNative === 'before-root-execute') root.template.Description = 'another writer saved the native root';
    await input.beforeUpdate?.();
    if (!skipRootApply) {
      root.template = JSON.parse(input.templateBody);
      const state = current().manifest.cloudTrail;
      events.push(`persist:${state?.archive?.state ?? 'none'}/${state?.trail?.state ?? 'none'}`);
    }
  });
  const stages = new Map<OwnedStackSnapshot, 'missing' | 'REVIEW_IN_PROGRESS' | 'CREATE_COMPLETE'>(
    [archive, trail].map((snapshot) => [snapshot, empty ? 'missing' : 'CREATE_COMPLETE']));
  const changeSets = new Map<OwnedStackSnapshot, string>();
  let trusted = !empty;
  const organization = { Id: organizationId, MasterAccountId: management, FeatureSet: 'ALL' };
  vi.spyOn(OrganizationsClient.prototype, 'send').mockImplementation((async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'ListPoliciesCommand': return { Policies: [] };
      case 'DescribeOrganizationCommand': return { Organization: organization };
      case 'ListAWSServiceAccessForOrganizationCommand': events.push('trusted'); return { EnabledServicePrincipals: trusted ? [{ ServicePrincipal: 'cloudtrail.amazonaws.com' }] : [] };
      case 'EnableAWSServiceAccessCommand':
        expect(command).toMatchObject({ input: { ServicePrincipal: 'cloudtrail.amazonaws.com' } });
        events.push('enable-trust'); trusted = true; return {};
      default: throw new Error(`unexpected Organizations ${command.constructor.name}`);
    }
  }) as never);
  vi.spyOn(STSClient.prototype, 'send').mockImplementation((async function (this: STSClient) {
    events.push('archive-caller');
    if (raw.homeRegion !== region) throw new Error('unexpected archive STS call in opt-in fixture');
    expect(await this.config.credentials()).toMatchObject({ accessKeyId: infra });
    expect(await this.config.region()).toBe(region);
    if (changeRootAccountResource) root.template.Resources[inventory.accounts['foundation/org-infra'].logicalId].Properties!.AccountName = 'different account';
    return { Account: memberCaller, Arn: `arn:aws:sts::${memberCaller}:assumed-role/OrganizationAccountAccessRole/org-forge-foundation` };
  }) as never);
  vi.spyOn(SSOAdminClient.prototype, 'send').mockImplementation((async (command: { constructor: { name: string }; input: unknown }) => {
    switch (command.constructor.name) {
      case 'ListInstancesCommand': events.push('instances'); return { Instances: [{ InstanceArn: instance, IdentityStoreId: store, OwnerAccountId: management, Status: 'ACTIVE' }] };
      case 'ListRegionsCommand':
        expect(command.input).toMatchObject({ InstanceArn: instance });
        if (admin === 'unreadable-primary') throw new Error('not authorized');
        return { Regions: [{ RegionName: region, IsPrimaryRegion: true, Status: 'ACTIVE' }] };
      case 'DescribePermissionSetCommand':
        expect(command.input).toEqual({ InstanceArn: instance, PermissionSetArn: set });
        return { PermissionSet: { Name: 'OrganizationAdmin', PermissionSetArn: set } };
      case 'ListAccountAssignmentsCommand': {
        expect(command.input).toMatchObject({ InstanceArn: instance, PermissionSetArn: set, AccountId: infra });
        events.push('assignment');
        const binding = { AccountId: admin === 'wrong-account' ? management : infra, PermissionSetArn: set, PrincipalType: 'GROUP', PrincipalId: group };
        if (admin !== 'extra-assignment') return { AccountAssignments: [binding] };
        return (command.input as { NextToken?: string }).NextToken
          ? { AccountAssignments: [{ ...binding, PrincipalType: 'USER', PrincipalId: 'another-principal' }] }
          : { AccountAssignments: [binding], NextToken: 'next-page' };
      }
      default: throw new Error(`unexpected SSO ${command.constructor.name}`);
    }
  }) as never);
  vi.spyOn(IdentitystoreClient.prototype, 'send').mockImplementation((async (command: { input: unknown }) => {
    expect(command.input).toEqual({ IdentityStoreId: store, GroupId: group });
    return { DisplayName: 'OrgAdmins', GroupId: group, IdentityStoreId: store };
  }) as never);
  const notFound = (name: string, message = 'not found') => Object.assign(new Error(message), { name });
  vi.spyOn(CloudFormationClient.prototype, 'send').mockImplementation((async function (this: CloudFormationClient, command: { constructor: { name: string }; input: Record<string, string> }) {
    const name = command.input.StackName;
    const sdk = command.constructor.name;
    const stack = [root, groups, archive, trail].find((s) => name === s.stackName || name === s.stackId);
    if (!stack) throw new Error(`unexpected CloudFormation ${sdk} ${name}`);
    const inInfra = stack === groups || stack === archive;
    expect(await this.config.credentials()).toMatchObject({ accessKeyId: inInfra ? infra : management });
    expect(await this.config.region()).toBe(region);
    events.push(`${sdk}:${stack.stackName}`);
    const stage = stages.get(stack);
    switch (sdk) {
      case 'CreateChangeSetCommand': {
        expect(stage).toBe('missing');
        expect(command.input.ChangeSetType).toBe('CREATE');
        expect(JSON.parse(command.input.TemplateBody)).toEqual(stack.template);
        if (stack === archive && editNative === 'prepare-archive') root.template.Description = 'another writer saved the native root';
        const Id = `arn:aws:cloudformation:${region}:${inInfra ? infra : management}:changeSet/${command.input.ChangeSetName}/fixture`;
        changeSets.set(stack, Id); stages.set(stack, 'REVIEW_IN_PROGRESS');
        return { Id, StackId: stack.stackId };
      }
      case 'DescribeChangeSetCommand':
        expect(command.input.ChangeSetName).toBe(changeSets.get(stack));
        return { StackId: stack.stackId, StackName: stack.stackName, ChangeSetId: changeSets.get(stack), Status: 'CREATE_COMPLETE',
          ExecutionStatus: stage === 'CREATE_COMPLETE' ? 'EXECUTE_COMPLETE' : 'AVAILABLE', Tags: [{ Key: 'org-forge:installation', Value: installationId }],
          Changes: Object.entries(stack.template.Resources).map(([LogicalResourceId, resource]) => ({ Type: 'Resource',
            ResourceChange: { LogicalResourceId, Action: 'Add', ResourceType: resource.Type } })) };
      case 'ExecuteChangeSetCommand': {
        const receipt = current().manifest.cloudTrail?.[stack === archive ? 'archive' : 'trail'];
        expect(receipt).toMatchObject({ state: 'pending', stackId: stack.stackId, createChangeSetId: command.input.ChangeSetName, revision });
        expect(command.input.ChangeSetName).toBe(changeSets.get(stack));
        stages.set(stack, 'CREATE_COMPLETE');
        return {};
      }
      case 'DescribeStacksCommand':
        if (stage === 'missing') throw notFound('ValidationError', 'Stack does not exist');
        return { Stacks: [{ StackName: stack.stackName, StackId: stack.stackId, StackStatus: stage ?? stack.status,
        Tags: Object.entries(stack.tags).map(([Key, Value]) => ({ Key, Value })),
        Outputs: Object.entries(stack.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })) }] };
      case 'GetTemplateCommand': return { TemplateBody: JSON.stringify(stack.template) };
      case 'ListStackResourcesCommand': return { StackResourceSummaries: Object.entries(stack.physicalIds).map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId })) };
      default: throw new Error(`unexpected CloudFormation ${sdk} ${name}`);
    }
  }) as never);
  const connection = async ({ config }: CloudTrailClient | IAMClient) => ({ credentials: await config.credentials(), region: await config.region() });
  let cloudTrailConnection: Awaited<ReturnType<typeof connection>> | undefined;
  vi.spyOn(CloudTrailClient.prototype, 'send').mockImplementation((async function (this: CloudTrailClient, command: { constructor: { name: string }; input: unknown }) {
    cloudTrailConnection = await connection(this);
    expect(cloudTrailConnection).toMatchObject({ credentials: { accessKeyId: management }, region });
    expect(command.input).toEqual(command.constructor.name === 'GetEventSelectorsCommand' ? { TrailName: trailArn } : { Name: trailArn });
    events.push(command.constructor.name);
    switch (command.constructor.name) {
      case 'GetTrailCommand':
        if (stages.get(trail) !== 'CREATE_COMPLETE') throw notFound('TrailNotFoundException');
        return { Trail: { Name: 'OrgForgeOrganizationTrail', TrailARN: trailArn, HomeRegion: region, S3BucketName: bucket,
          IsOrganizationTrail: true, IsMultiRegionTrail: true, IncludeGlobalServiceEvents: true, LogFileValidationEnabled: true } };
      case 'GetEventSelectorsCommand': return { TrailARN: trailArn, EventSelectors: [{ IncludeManagementEvents: true, ReadWriteType: 'All' }] };
      case 'GetTrailStatusCommand': return { IsLogging: logging, LatestDeliveryTime: new Date() };
      default: throw new Error(`unexpected CloudTrail ${command.constructor.name}`);
    }
  }) as never);
  const iam = vi.spyOn(IAMClient.prototype, 'send').mockImplementation((async function (this: IAMClient, command: { constructor: { name: string }; input: unknown }) {
    expect(await connection(this)).toEqual(cloudTrailConnection);
    expect(await this.config.maxAttempts()).toBe(1);
    events.push(command.constructor.name);
    switch (command.constructor.name) {
      case 'ListRolesCommand':
        expect(command.input).toEqual({ PathPrefix: serviceRole.Path });
        return { Roles: [], IsTruncated: false };
      case 'CreateServiceLinkedRoleCommand':
        expect(command.input).toEqual({ AWSServiceName: 'cloudtrail.amazonaws.com' });
        return { Role: serviceRole };
      case 'GetRoleCommand':
        expect(command.input).toEqual({ RoleName: serviceRole.RoleName });
        return { Role: serviceRole };
      default: throw new Error(`unexpected IAM ${command.constructor.name}`);
    }
  }) as never);
  vi.spyOn(S3Client.prototype, 'send').mockImplementation((async function (this: S3Client, command: { constructor: { name: string }; input: unknown }) {
    expect(await this.config.credentials()).toMatchObject({ accessKeyId: infra });
    expect(await this.config.region()).toBe(region);
    expect(command.constructor.name).toBe('GetBucketPolicyCommand');
    expect(command.input).toEqual({ Bucket: bucket, ExpectedBucketOwner: infra });
    events.push('bucket-policy');
    if (stages.get(archive) !== 'CREATE_COMPLETE') throw notFound('NoSuchBucket');
    return { Policy: JSON.stringify(archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument) };
  }) as never);
  return { events, writes, root, archive, current, iam, disable: () => { raw.audit.cloudTrail.enabled = false; },
    removeDedicatedStacks: () => { stages.set(archive, 'missing'); stages.set(trail, 'missing'); },
    editDuringCreate: () => { editNative = 'prepare-archive'; }, editBeforeRootExecute: () => { editNative = 'before-root-execute'; },
    discardRootWrite: () => { skipRootApply = true; }, changeRootAccountResource: () => { changeRootAccountResource = true; },
    useOptInHome: () => {
      raw.homeRegion = 'af-south-1';
      root.stackId = root.stackId.replace(region, raw.homeRegion);
      const manifest = current().manifest;
      root.template.Metadata!.OrgForgeInventory = { ...manifest, installation: { ...manifest.installation, homeRegion: raw.homeRegion } };
    } };
}

const approved = (publisher: boolean, input: NodeJS.ProcessEnv = env) => publisher
  ? runReconcileProjectAccessCommand(input)
  : runReconcileFoundationCommand(input);

test.each([false, true])('approved enabled Reconcile checks exact status after readiness without deploying changes (publisher=%s)', async (publisher) => {
  const f = fixture();
  await approved(publisher);
  expect(f.events[0]).toBe('ready');
  expect(f.events.filter((name) => name === 'GetTrailStatusCommand')).toEqual(['GetTrailStatusCommand']);
  expect(f.events).toContain('assignment');
  expect(f.events).toContain('bucket-policy');
  if (publisher) {
    expect(f.events.indexOf('handoff')).toBeLessThan(f.events.indexOf('GetTrailStatusCommand'));
    expect(f.events.at(-1)).toBe('publish');
  }
  expect(f.events.some((name) => /CreateChangeSet|ExecuteChangeSet|DeleteStack/.test(name))).toBe(false);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

test.each([false, true])('disabling an installed feature after manual removal leaves both receipts and resources alone (publisher=%s)', async (publisher) => {
  const f = fixture();
  const before = structuredClone(f.root.template);
  f.disable(); f.removeDedicatedStacks();
  await approved(publisher);
  expect(f.events).toEqual(publisher ? ['ready', 'handoff', 'publish'] : ['ready']);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.root.template).toEqual(before);
  expect(f.writes).toEqual([]);
});

test('a stopped owned trail fails Reconcile before any archive changes or project access publication', async () => {
  const f = fixture({ logging: false });
  await expect(approved(true)).rejects.toThrow(/not-logging/);
  expect(f.events).toContain('handoff');
  expect(f.events.at(-1)).toBe('GetTrailStatusCommand');
  expect(f.events.some((name) => /CreateChangeSet|ExecuteChangeSet|DeleteStack/.test(name))).toBe(false);
  expect(f.writes).toEqual([]);
  expect(fakes.publish).not.toHaveBeenCalled();
});

test('standalone Phase2 does not inspect IAM, the archive, or the trail when enabled', async () => {
  const f = fixture();
  await runPhase2Command({});
  expect(f.events).toEqual(['ready']);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

test('a revision passed by the caller cannot override the approved CodeBuild revision', async () => {
  const f = fixture();
  await expect(runPhase2Command(env, { approvedReconcile: true, cloudTrailRevision: 'b'.repeat(40) })).rejects.toThrow(/revision/i);
  expect(f.events).toEqual([]);
  expect(fakes.phase2).not.toHaveBeenCalled();
});

test.each([false, true])('approved entrypoint rejects absent, malformed, and mismatched revisions before Phase2 (publisher=%s)', async (publisher) => {
  const f = fixture();
  for (const values of [{ ORG_FORGE_ACCESS_REVISION: undefined }, { CODEBUILD_RESOLVED_SOURCE_VERSION: undefined },
    { ORG_FORGE_ACCESS_REVISION: 'b'.repeat(40) }, { ORG_FORGE_ACCESS_REVISION: 'a'.repeat(39), CODEBUILD_RESOLVED_SOURCE_VERSION: 'a'.repeat(39) }]) {
    await expect(approved(publisher, { ...env, ...values })).rejects.toThrow(/approved source revision/);
  }
  expect(fakes.phase2).not.toHaveBeenCalled();
  expect(fakes.load).not.toHaveBeenCalled();
  expect(f.events).toEqual([]);
});

test.each(['wrong-account', 'extra-assignment', 'unreadable-primary'] as const)('an unverified admin (%s) leaves delivery enabled with deny-all human reads', async (admin) => {
  const f = fixture({ admin });
  await approved(false);
  expect(f.events).toContain('GetTrailStatusCommand');
  expect(f.writes).toEqual([]);
  expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/binding unverified.*deny-all.*required/i));
  expect(console.warn).not.toHaveBeenCalledWith(expect.stringMatching(/human reads denied/i));
});

test('a mismatched live archive caller fails before the first dedicated CloudFormation or CloudTrail read', async () => {
  const f = fixture({ memberCaller: '999999999999' });
  await expect(approved(false)).rejects.toThrow(/archive.*caller|org-infra.*caller/i);
  expect(f.events).toEqual(['ready', 'archive-caller']);
});

test('the approved path refuses an opt-in organization home Region rather than silently losing member coverage', async () => {
  const f = fixture({ empty: true });
  f.useOptInHome();
  await expect(approved(false)).rejects.toThrow(/default-enabled.*home Region/i);
  expect(f.events).toEqual(['ready']);
});

test('a refreshed root with a changed org-infra CFN resource is not valid ownership evidence', async () => {
  const f = fixture();
  f.changeRootAccountResource();
  await expect(approved(false)).rejects.toThrow(/CloudTrail root.*org-infra binding changed/);
  expect(f.events.some((event) => event === 'GetTrailCommand' || event.includes(archiveName))).toBe(false);
});

test('an intervening native root revision cannot be overwritten by a pending CloudTrail checkpoint', async () => {
  const f = fixture({ empty: true });
  f.editDuringCreate();
  await expect(approved(false)).rejects.toThrow(/root.*(?:changed|fingerprint)|stale inventory/i);
  expect(f.events).toContain(`CreateChangeSetCommand:${archiveName}`);
  expect(f.events).not.toContain(`ExecuteChangeSetCommand:${archiveName}`);
  expect(f.root.template.Description).toBe('another writer saved the native root');
  expect(f.current().manifest.cloudTrail).toBeUndefined();
  expect(f.writes).toEqual([]);
});

test('the default first enable journals both native CREATEs before execution and reports status before access publication', async () => {
  const f = fixture({ empty: true });
  f.root.template.Description = 'unrelated native root content';
  await approved(true);
  expect(f.events.filter((event) => /bucket-policy|ChangeSetCommand:|persist:|enable-trust|ListRolesCommand|CreateServiceLinkedRoleCommand|GetRoleCommand|GetTrailStatusCommand|publish/.test(event) &&
      !event.startsWith('DescribeChangeSetCommand:'))).toEqual([
    'bucket-policy', `CreateChangeSetCommand:${archiveName}`, 'persist:pending/none', `ExecuteChangeSetCommand:${archiveName}`,
    'persist:owned/none', 'bucket-policy', 'enable-trust', 'ListRolesCommand', 'CreateServiceLinkedRoleCommand', 'GetRoleCommand',
    `CreateChangeSetCommand:${trailName}`, 'persist:owned/pending',
    `ExecuteChangeSetCommand:${trailName}`, 'persist:owned/owned', 'GetTrailStatusCommand', 'publish',
  ]);
  expect(f.root.template.Description).toBe('unrelated native root content');
  expect(f.current().manifest.cloudTrail).toMatchObject({ archive: { state: 'owned', revision, physicalId: bucket },
    trail: { state: 'owned', revision, physicalId: 'OrgForgeOrganizationTrail' } });
  expect(f.current().manifest.targets?.map((t) => t.stackName)).toEqual([DELEGATED_ACCESS_STACK]);
  expect(Object.keys(f.current().manifest.stacks)).not.toContain(trailName);
});

test.each(['before execute', 'after persistence'] as const)('root fingerprint is checked %s before executing the dedicated CREATE', async (phase) => {
  const f = fixture({ empty: true });
  if (phase === 'before execute') f.editBeforeRootExecute(); else f.discardRootWrite();
  await expect(approved(false)).rejects.toThrow(phase === 'before execute' ? /root template changed/ : /root checkpoint did not verify/);
  expect(f.events).toContain(`CreateChangeSetCommand:${archiveName}`);
  expect(f.events).not.toContain(`ExecuteChangeSetCommand:${archiveName}`);
  expect(f.current().manifest.cloudTrail).toBeUndefined();
});

test('the new management IAM read is limited to SSO instances at the bound home endpoint', () => {
  const policy = managementPermissionStatements({ partition: 'aws', accountId: management, region });
  const statements = policy.map((s) => s.toStatementJson()).filter((s) => [s.Action].flat().includes('sso:ListRegions'));
  expect(statements).toEqual([{ Effect: 'Allow', Action: 'sso:ListRegions', Resource: 'arn:aws:sso:::instance/*',
    Condition: { StringEquals: { 'aws:RequestedRegion': region } } }]);
});
