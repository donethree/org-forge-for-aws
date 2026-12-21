import { expect, test, vi } from 'vitest';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CloudTrailClient, type EventSelector, type Trail } from '@aws-sdk/client-cloudtrail';
import { NoSuchEntityException, type IAMClient, type Role } from '@aws-sdk/client-iam';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import { S3Client } from '@aws-sdk/client-s3';
import { createCloudTrailAwsAdapter, type CloudTrailAwsAdapterOptions } from '../lib/cloudtrail/aws-adapter.js';
import type { CloudTrailOwnershipState } from '../lib/cloudtrail/ownership.js';
import { reconcileCloudTrail } from '../lib/cloudtrail/reconcile.js';
import { renderArchiveTemplate, renderTrailTemplate } from '../lib/cloudtrail/templates.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';

const target = { partition: 'aws', organizationId: 'o-abcdefghij', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', identityCenterRegion: 'eu-west-1' };
const trailArn = 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail';
const bucket = 'org-forge-cloudtrail-222222222222-us-west-2';
const enabled = { enabled: true, retentionDays: 180 } as const;
const revision = 'b'.repeat(40);
const time = new Date('2026-12-18T12:00:00.000Z');
const organization = { Id: 'o-abcdefghij', MasterAccountId: '111111111111', FeatureSet: 'ALL' };
const settings: Trail = { Name: 'OrgForgeOrganizationTrail', TrailARN: trailArn, HomeRegion: 'us-west-2', S3BucketName: bucket,
  IsOrganizationTrail: true, IsMultiRegionTrail: true, IncludeGlobalServiceEvents: true, LogFileValidationEnabled: true };
const selectors: EventSelector[] = [{ IncludeManagementEvents: true, ReadWriteType: 'All', DataResources: [], ExcludeManagementEventSources: [] }];
const exception = (name: string, message = 'sensitive AWS details') => Object.assign(new Error(message), { name });
const serviceRolePath = '/aws-service-role/cloudtrail.amazonaws.com/';
const serviceRole: Role = { RoleName: 'AWSServiceRoleForCloudTrail', Path: serviceRolePath,
  Arn: 'arn:aws:iam::111111111111:role/aws-service-role/cloudtrail.amazonaws.com/AWSServiceRoleForCloudTrail',
  RoleId: 'AROAFIXTURESERVICEROLE', CreateDate: time };
const otherRole: Role = { RoleName: 'OtherRole', Path: '/aws-service-role/cloudtrail.amazonaws.com/additional/',
  Arn: 'arn:aws:iam::111111111111:role/aws-service-role/cloudtrail.amazonaws.com/additional/OtherRole',
  RoleId: 'AROAFIXTUREOTHERROLE', CreateDate: time };
const iamList = ['ListRolesCommand', { PathPrefix: serviceRolePath }];
const iamCreate = ['CreateServiceLinkedRoleCommand', { AWSServiceName: 'cloudtrail.amazonaws.com' }];
const iamGet = ['GetRoleCommand', { RoleName: 'AWSServiceRoleForCloudTrail' }];

function evidence(kind: 'archive' | 'trail') {
  const archive = kind === 'archive';
  const accountId = archive ? '222222222222' : '111111111111';
  const name = archive ? 'OrgForgeCloudTrailArchiveStack' : 'OrgForgeCloudTrailStack';
  const stackId = `arn:aws:cloudformation:us-west-2:${accountId}:stack/${name}/stack-1`;
  const template = archive ? renderArchiveTemplate(target, 180) : renderTrailTemplate(target);
  const receipt = { state: 'pending' as const, accountId, region: 'us-west-2', stackId,
    createChangeSetId: `arn:aws:cloudformation:us-west-2:${accountId}:changeSet/org-forge-create/cs-1`,
    revision, templateFingerprint: templateFingerprint(template), lastApplyStartedAt: time.toISOString() };
  const physicalId = archive ? bucket : 'OrgForgeOrganizationTrail';
  const physical = archive ? { AuditBucket: bucket, AuditBucketPolicy: bucket } : { OrganizationTrail: physicalId };
  const outputs = archive ? [{ OutputKey: 'BucketName', OutputValue: bucket }] : [{ OutputKey: 'TrailArn', OutputValue: trailArn }];
  const tags = [{ Key: 'org-forge:installation', Value: 'org-forge:111111111111:o-abcdefghij' }];
  return { name, stackId, template, receipt, owned: { ...receipt, state: 'owned' as const, physicalId }, physical, outputs, tags };
}

function fixture(verifiedAdmin = true) {
  const archive = evidence('archive');
  const trail = evidence('trail');
  let rootFingerprint = 'first';
  let state: CloudTrailOwnershipState = { archive: archive.owned, trail: trail.owned };
  let trailStage: 'CREATE_COMPLETE' | 'REVIEW_IN_PROGRESS' | 'CREATE_FAILED' | 'missing' = 'CREATE_COMPLETE';
  let archiveStage: 'CREATE_COMPLETE' | 'UPDATE_COMPLETE' | 'REVIEW_IN_PROGRESS' | 'missing' = 'CREATE_COMPLETE';
  let failChangeSetId = false;
  let reviewExecutionStarted = false;
  let updateAlsoTouchesBucket = false;
  let archiveUpdate: { id: string; template: CfnTemplate } | undefined;
  const writes: string[] = [];
  const trace: { operation: string; input?: unknown; state?: CloudTrailOwnershipState }[] = [];
  const cfn = (bound: typeof archive, kind: 'archive' | 'trail') => vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const stage = kind === 'archive' ? archiveStage : trailStage;
    const setStage = (value: 'REVIEW_IN_PROGRESS' | 'CREATE_COMPLETE') => {
      if (kind === 'archive') archiveStage = value;
      else trailStage = value;
    };
    switch (command.constructor.name) {
      case 'DescribeStacksCommand':
        if (stage === 'missing') throw exception('ValidationError', `Stack with id ${bound.stackId} does not exist`);
        return { Stacks: [{ StackName: bound.name, StackId: bound.stackId, StackStatus: stage,
          Tags: stage === 'REVIEW_IN_PROGRESS' ? [] : bound.tags, Outputs: ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stage) ? bound.outputs : [] }] };
      case 'GetTemplateCommand': return { TemplateBody: JSON.stringify(kind === 'archive' && command.input.ChangeSetName === archiveUpdate?.id && archiveUpdate
        ? archiveUpdate.template : bound.template) };
      case 'ListStackResourcesCommand': return { StackResourceSummaries: Object.entries(bound.physical).map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId })) };
      case 'DescribeChangeSetCommand':
        if (kind === 'archive' && archiveUpdate && command.input.ChangeSetName === archiveUpdate.id) {
          return { StackId: bound.stackId, StackName: bound.name, ChangeSetId: archiveUpdate.id, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
            Changes: ['AuditBucketPolicy', ...(updateAlsoTouchesBucket ? ['AuditBucket'] : [])].map(LogicalResourceId => ({ Type: 'Resource',
              ResourceChange: { LogicalResourceId, Action: 'Modify', Replacement: 'False', ResourceType: bound.template.Resources[LogicalResourceId].Type,
                PhysicalResourceId: bucket } })) };
        }
        return { StackId: bound.stackId, StackName: bound.name,
        ChangeSetId: failChangeSetId ? `${bound.receipt.createChangeSetId}Other` : bound.receipt.createChangeSetId,
        Status: 'CREATE_COMPLETE', ExecutionStatus: stage === 'CREATE_COMPLETE' ? 'EXECUTE_COMPLETE' :
          kind === 'trail' && reviewExecutionStarted ? 'EXECUTE_IN_PROGRESS' : 'AVAILABLE', Tags: bound.tags,
        Changes: Object.entries(bound.template.Resources).map(([LogicalResourceId, resource]) => ({ Type: 'Resource',
          ResourceChange: { LogicalResourceId, Action: 'Add', ResourceType: resource.Type } })) };
      case 'ExecuteChangeSetCommand':
        writes.push('execute');
        trace.push({ operation: `${kind}-execute`, input: command.input, state: structuredClone(state) });
        if (kind === 'archive' && archiveUpdate && command.input.ChangeSetName === archiveUpdate.id) {
          expect(command.input.StackName).toBe(archive.stackId);
          archive.template = archiveUpdate.template;
          archiveStage = 'UPDATE_COMPLETE';
          return {};
        }
        expect(command.input).toMatchObject({ StackName: bound.stackId, ChangeSetName: bound.receipt.createChangeSetId });
        expect(state[kind]).toEqual(bound.receipt);
        setStage('CREATE_COMPLETE');
        return {};
      case 'CreateChangeSetCommand':
        writes.push('prepare');
        trace.push({ operation: `${kind}-prepare`, input: command.input });
        if (kind === 'archive' && command.input.ChangeSetType === 'UPDATE') {
          expect(command.input).toMatchObject({ StackName: archive.stackId });
          expect(command.input).not.toHaveProperty('RoleARN');
          archiveUpdate = { id: `${archive.receipt.createChangeSetId.split('/')[0]}/${command.input.ChangeSetName}/update-1`,
            template: JSON.parse(String(command.input.TemplateBody)) };
          return { Id: archiveUpdate.id, StackId: archive.stackId };
        }
        expect(command.input).toMatchObject({ ChangeSetType: 'CREATE', StackName: bound.name });
        expect(stage).toBe('missing');
        bound.receipt.createChangeSetId = bound.owned.createChangeSetId = `${bound.receipt.createChangeSetId.split('/')[0]}/${command.input.ChangeSetName}/cs-1`;
        setStage('REVIEW_IN_PROGRESS');
        return { Id: bound.receipt.createChangeSetId, StackId: bound.stackId };
    }
    throw new Error(`unexpected ${kind} CloudFormation ${command.constructor.name}`);
  });
  const managementCfn = cfn(trail, 'trail');
  const archiveCfn = cfn(archive, 'archive');
  const describeOrganization = vi.fn(async () => organization);
  const trusted = vi.fn(async (_token?: string): Promise<{ EnabledServicePrincipals?: { ServicePrincipal: string }[]; NextToken?: string }> => ({
    EnabledServicePrincipals: [{ ServicePrincipal: 'cloudtrail.amazonaws.com' }],
  }));
  const org = vi.fn(async (command: { constructor: { name: string }; input: { NextToken?: string; ServicePrincipal?: string } }) => {
    switch (command.constructor.name) {
      case 'DescribeOrganizationCommand': return { Organization: await describeOrganization() };
      case 'ListAWSServiceAccessForOrganizationCommand': return trusted(command.input.NextToken);
      case 'EnableAWSServiceAccessCommand': writes.push('enable'); trace.push({ operation: 'enable', input: command.input }); return {};
      default: throw new Error(`unexpected Organizations ${command.constructor.name}`);
    }
  });
  const getTrail = vi.fn(async (): Promise<Trail> => {
    if (trailStage !== 'CREATE_COMPLETE') throw exception('TrailNotFoundException');
    return settings;
  });
  const getSelectors = vi.fn(async (): Promise<{ TrailARN: string; EventSelectors?: EventSelector[]; AdvancedEventSelectors?: object[] }> => ({
    TrailARN: trailArn, EventSelectors: selectors,
  }));
  const getStatus = vi.fn(async (): Promise<{ IsLogging?: boolean; LatestDeliveryError?: string; LatestDeliveryTime?: Date }> => ({ IsLogging: true, LatestDeliveryTime: time }));
  const ct = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }, _options?: { abortSignal?: AbortSignal }) => {
    switch (command.constructor.name) {
      case 'GetTrailCommand': return { Trail: await getTrail() };
      case 'GetEventSelectorsCommand': return getSelectors();
      case 'GetTrailStatusCommand': trace.push({ operation: 'status', input: command.input }); return getStatus();
      default: throw new Error(`unexpected CloudTrail ${command.constructor.name}`);
    }
  });
  const s3 = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }): Promise<{ Policy?: string }> => {
    if (command.constructor.name !== 'GetBucketPolicyCommand') throw new Error(`unexpected S3 ${command.constructor.name}`);
    trace.push({ operation: 'archive-policy', input: command.input });
    if (archiveStage === 'missing') throw exception('NoSuchBucket');
    return { Policy: JSON.stringify(archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument) };
  });
  const listRoles = vi.fn(async (_input: Record<string, unknown>): Promise<unknown> => ({ Roles: [], IsTruncated: false }));
  const createRole = vi.fn(async (): Promise<unknown> => ({ Role: serviceRole }));
  const getRole = vi.fn(async (): Promise<unknown> => ({ Role: serviceRole }));
  const iam = vi.fn(async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
    const { name } = command.constructor;
    trace.push({ operation: name, input: command.input });
    switch (name) {
      case 'ListRolesCommand': return listRoles(command.input);
      case 'CreateServiceLinkedRoleCommand': return createRole();
      case 'GetRoleCommand': return getRole();
      default: throw new Error(`unexpected IAM ${name}`);
    }
  });
  const report = vi.fn();
  const persistOwnership = vi.fn(async (expected: string, next: CloudTrailOwnershipState) => {
    expect(expected).toBe(rootFingerprint);
    state = structuredClone(next);
    rootFingerprint += '-next';
    writes.push('persist');
    trace.push({ operation: 'root-persist', input: expected, state });
  });
  const options: CloudTrailAwsAdapterOptions = {
    target: verifiedAdmin ? target : { ...target, identityCenterRegion: undefined }, revision,
    ownership: { readOwnership: async () => ({ state: Object.keys(state).length ? state : undefined, rootFingerprint }), persistOwnership },
    management: { cloudFormation: { send: managementCfn } as unknown as CloudFormationClient,
      organizations: { send: org } as unknown as OrganizationsClient, cloudTrail: { sender: { send: ct } as unknown as CloudTrailClient },
      iam: { sender: { send: iam } as unknown as IAMClient } },
    archive: { cloudFormation: { send: archiveCfn } as unknown as CloudFormationClient, s3: { sender: { send: s3 } as unknown as S3Client } },
    now: () => time, report,
  };
  const deps = createCloudTrailAwsAdapter(options);
  return { deps, options, trail, archive, managementCfn, archiveCfn, ct, org, s3, iam, listRoles, createRole, getRole,
    writes, trace, getTrail, getStatus, getSelectors, trusted, describeOrganization, report,
    get state() { return state; },
    setTrail: (receipt?: CloudTrailOwnershipState['trail'], stage: typeof trailStage = 'CREATE_COMPLETE') => {
      if (receipt) state.trail = receipt;
      else delete state.trail;
      trailStage = stage;
    },
    clearArchiveStack: () => { delete state.archive; archiveStage = 'missing'; },
    archivePending: () => { state.archive = archive.receipt; },
    includeBucketInUpdate: () => { updateAlsoTouchesBucket = true; },
    breakChangeSetId: () => { failChangeSetId = true; },
    startReviewExecution: () => { reviewExecutionStarted = true; },
  };
}

const iamCommands = (f: ReturnType<typeof fixture>) => f.iam.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input]);

test.each(['log-delivery-error', 'trail-settings-unverified'] as const)('tightens only owned archive reads on %s and still fails', async failure => {
  const f = fixture(false);
  const originalReceipt = structuredClone(f.state);
  if (failure === 'log-delivery-error') f.getStatus.mockResolvedValueOnce({ IsLogging: true, LatestDeliveryError: 'private details' });
  else f.getSelectors.mockResolvedValueOnce({ TrailARN: trailArn, EventSelectors: [{ ...selectors[0], ReadWriteType: 'WriteOnly' }] });
  const old = structuredClone(f.archive.template);
  await expect(reconcileCloudTrail({ ...enabled, retentionDays: 90 }, f.deps)).rejects.toThrow(failure);
  expect(f.writes).toEqual(['prepare', 'execute']);
  const policy = f.archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument;
  expect(policy).toEqual(renderArchiveTemplate({ ...target, identityCenterRegion: undefined }, 180).Resources.AuditBucketPolicy.Properties?.PolicyDocument);
  old.Resources.AuditBucketPolicy.Properties!.PolicyDocument = policy;
  expect(f.archive.template).toEqual(old);
  const operations = f.trace.map(event => event.operation);
  expect(operations.indexOf('status')).toBeLessThan(operations.indexOf('archive-prepare'));
  expect(operations.slice(operations.indexOf('archive-execute'))).toEqual(['archive-execute', 'archive-policy', 'status']);
  expect(f.org.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(['DescribeOrganizationCommand']);
  expect(f.state).toEqual(originalReceipt);
  expect(f.getStatus).toHaveBeenCalledTimes(2);
  expect(f.ct.mock.calls.filter(([cmd]) => cmd.constructor.name === 'GetTrailStatusCommand').map(([cmd, request]) => [cmd.input, request?.abortSignal]))
    .toEqual([[{ Name: trailArn }, expect.any(AbortSignal)], [{ Name: trailArn }, expect.any(AbortSignal)]]);
  expect(f.report.mock.calls.map(([event]) => event.category)).toContain('archive-human-reads-denied');
  expect(JSON.stringify(f.report.mock.calls)).not.toContain('private details');
});

test.each(['unknown live policy', 'bucket change in change set', 'pending archive', 'changed native pin', 'late live policy drift', 'unverified post-update policy'] as const)(
  'requires manual recovery on %s without claiming denial was installed', async scenario => {
    const f = fixture(false);
    const oldPolicy = JSON.stringify(f.archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument);
    f.getStatus.mockResolvedValue({ IsLogging: false });
    switch (scenario) {
      case 'unknown live policy': f.s3.mockResolvedValue({ Policy: '{"Statement":[]}' }); break;
      case 'bucket change in change set': f.includeBucketInUpdate(); break;
      case 'pending archive': f.archivePending(); break;
      case 'changed native pin':
        f.getStatus.mockImplementationOnce(async () => {
          f.archive.template.Description = 'another writer touched the archive';
          return { IsLogging: false };
        });
        break;
      case 'late live policy drift':
        f.s3.mockResolvedValueOnce({ Policy: oldPolicy }).mockResolvedValueOnce({ Policy: oldPolicy })
          .mockResolvedValueOnce({ Policy: '{"Statement":[]}' });
        break;
      case 'unverified post-update policy': f.s3.mockResolvedValue({ Policy: oldPolicy }); break;
    }
    const originalReceipt = structuredClone(f.state);
    await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/not-logging.*archive.*manual recovery/i);
    expect(f.writes).toEqual(scenario === 'unverified post-update policy' ? ['prepare', 'execute'] :
      scenario === 'bucket change in change set' || scenario === 'late live policy drift' ? ['prepare'] : []);
    expect(f.getStatus).toHaveBeenCalledTimes(scenario === 'unverified post-update policy' ? 2 : 1);
    expect(f.org.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(['DescribeOrganizationCommand']);
    expect(f.state).toEqual(originalReceipt);
    expect(f.report.mock.calls.map(([event]) => event.category)).toEqual(['archive-read-denial-unverified', 'not-logging']);
  },
);

test('does not execute the policy-only change set if the live policy drifts during the final root read', async () => {
  const f = fixture(false);
  f.getStatus.mockResolvedValue({ IsLogging: false });
  let livePolicy = JSON.stringify(f.archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument);
  f.s3.mockImplementation(async () => ({ Policy: livePolicy }));
  const deps = createCloudTrailAwsAdapter({ ...f.options, ownership: {
    ...f.options.ownership,
    async readOwnership() {
      if (f.trace.some(event => event.operation === 'archive-prepare')) livePolicy = '{"Statement":[]}';
      return f.options.ownership.readOwnership();
    },
  } });

  await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow(/not-logging.*archive.*manual recovery/i);
  expect(f.writes).toEqual(['prepare']);
  expect(f.report.mock.calls.map(([event]) => event.category)).toEqual(['archive-read-denial-unverified', 'not-logging']);
});

test.each([
  ['missing owned trail', /missing recorded trail/],
  ['unreadable owned trail', /exact trail unreadable/],
  ['unreadable exact target with no trail receipt', /exact trail unreadable/],
  ['mismatched live identity', /exact trail identity or home Region mismatch/],
  ['missing native stack', /missing recorded stack/],
  ['invalid native output binding', /native stack output TrailArn is not bound/],
] as const)('tightens only owned archive reads on a preflight failure: %s', async (scenario, failure) => {
  const f = fixture(false);
  switch (scenario) {
    case 'missing owned trail': f.getTrail.mockRejectedValueOnce(exception('TrailNotFoundException')); break;
    case 'unreadable exact target with no trail receipt':
      f.setTrail(undefined, 'missing');
      // An unreadable exact target is not proof that it is absent or owned.
      f.getTrail.mockRejectedValueOnce(exception('AccessDeniedException'));
      break;
    case 'unreadable owned trail': f.getTrail.mockRejectedValueOnce(exception('AccessDeniedException')); break;
    case 'mismatched live identity': f.getTrail.mockResolvedValueOnce({ ...settings, HomeRegion: 'us-east-1' }); break;
    case 'missing native stack': f.setTrail(f.trail.owned, 'missing'); break;
    case 'invalid native output binding': f.trail.template.Outputs!.TrailArn = { Value: trailArn }; break;
  }
  const originalReceipt = structuredClone(f.state);
  await expect(reconcileCloudTrail({ ...enabled, retentionDays: 90 }, f.deps)).rejects.toThrow(failure);
  expect(f.trace.filter(event => /prepare|execute|persist|enable/.test(event.operation)).map(event => event.operation))
    .toEqual(['archive-prepare', 'archive-execute']);
  expect(f.archive.template).toEqual(renderArchiveTemplate({ ...target, identityCenterRegion: undefined }, 180));
  expect(f.state).toEqual(originalReceipt);
  expect(f.getStatus).not.toHaveBeenCalled();
  expect(f.org.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(['DescribeOrganizationCommand']);
  expect(f.report.mock.calls.map(([event]) => event.category)).toContain('archive-human-reads-denied');
});

test('an unreadable trail and unverified live archive policy retain the safe trail error and require manual recovery', async () => {
  const f = fixture(false);
  f.getTrail.mockRejectedValueOnce(exception('AccessDeniedException'));
  f.s3.mockResolvedValue({ Policy: '{"Statement":[]}' });
  const error = await reconcileCloudTrail(enabled, f.deps).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/exact trail unreadable.*archive.*manual recovery/i);
  expect((error as Error).message).not.toContain('sensitive AWS details');
  expect(f.writes).toEqual([]);
  expect(f.getStatus).not.toHaveBeenCalled();
  expect(f.report.mock.calls.map(([event]) => event.category)).toEqual(['archive-read-denial-unverified']);
});

test.each(['foreign native stack', 'foreign live trail', 'foreign live identity', 'wrong pending revision', 'wrong trail checkpoint account',
  'pending archive', 'unverified root', 'unverified bucket owner', 'verified admin'] as const)(
  'does not mutate the archive on trail verification failure with %s', async scenario => {
    const f = fixture(scenario === 'verified admin');
    let deps = f.deps;
    f.getTrail.mockRejectedValueOnce(exception('AccessDeniedException'));
    switch (scenario) {
      case 'foreign native stack': f.setTrail(undefined); break;
      case 'foreign live trail':
      case 'foreign live identity':
        f.setTrail(undefined, 'missing');
        f.getTrail.mockReset().mockResolvedValue({ ...settings, ...(scenario === 'foreign live identity' ? { HomeRegion: 'us-east-1' } : {}) });
        break;
      case 'wrong pending revision': f.setTrail({ ...f.trail.receipt, revision: 'c'.repeat(40) }, 'REVIEW_IN_PROGRESS'); break;
      case 'wrong trail checkpoint account':
        f.setTrail({ ...f.trail.owned, accountId: '333333333333', stackId: f.trail.stackId.replace('111111111111', '333333333333'),
          createChangeSetId: f.trail.owned.createChangeSetId.replace('111111111111', '333333333333') });
        break;
      case 'pending archive': f.archivePending(); break;
      case 'unverified root':
        deps = createCloudTrailAwsAdapter({ ...f.options, ownership: { ...f.options.ownership,
          readOwnership: async () => { throw new Error('root identity changed'); } } });
        break;
      case 'unverified bucket owner': f.s3.mockRejectedValueOnce(exception('AccessDenied')); break;
    }
    await expect(reconcileCloudTrail(enabled, deps)).rejects.toThrow(/recovery|different approved revision|root identity changed/i);
    expect(f.writes).toEqual([]);
    expect(f.getStatus).not.toHaveBeenCalled();
    expect(f.report.mock.calls.map(([event]) => event.category)).not.toContain('archive-human-reads-denied');
  },
);

test('a failed status with an already verified deny-all policy does not update retention or read status again', async () => {
  const f = fixture(false);
  f.archive.template = renderArchiveTemplate({ ...target, identityCenterRegion: undefined }, 180);
  f.getStatus.mockResolvedValue({ IsLogging: false });
  await expect(reconcileCloudTrail({ ...enabled, retentionDays: 90 }, f.deps)).rejects.toThrow(/not-logging; operator recovery/);
  expect(f.writes).toEqual([]);
  expect(f.getStatus).toHaveBeenCalledTimes(1);
  expect(f.s3).toHaveBeenCalledTimes(2);
  expect(f.report.mock.calls.map(([event]) => event.category)).toEqual(['not-logging']);
});

test('first trail CREATE provisions the exact missing CloudTrail service role', async () => {
  const f = fixture();
  f.clearArchiveStack();
  f.setTrail(undefined, 'missing');
  f.trusted.mockResolvedValueOnce({ EnabledServicePrincipals: [] });
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(f.trace.map(entry => entry.operation)).toEqual([
    'archive-policy', 'archive-prepare', 'root-persist', 'archive-execute', 'root-persist', 'archive-policy',
    'enable', 'ListRolesCommand', 'CreateServiceLinkedRoleCommand', 'GetRoleCommand',
    'trail-prepare', 'root-persist', 'trail-execute', 'root-persist', 'status',
  ]);
  expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet]);
  expect(f.trace.filter(entry => entry.operation === 'root-persist').map(entry => [entry.input, entry.state])).toEqual([
    ['first', { archive: f.archive.receipt }], ['first-next', { archive: f.archive.owned }],
    ['first-next-next', { archive: f.archive.owned, trail: f.trail.receipt }],
    ['first-next-next-next', { archive: f.archive.owned, trail: f.trail.owned }],
  ]);
  const trailPrepare = f.trace.find(entry => entry.operation === 'trail-prepare')?.input as { TemplateBody: string };
  expect(JSON.parse(trailPrepare.TemplateBody).Resources.OrganizationTrail.Properties.S3BucketName).toBe(bucket);
  expect(f.trace.filter(entry => entry.operation === 'archive-policy').at(-1)?.input).toEqual({ Bucket: bucket, ExpectedBucketOwner: '222222222222' });
  expect(f.trace.at(-1)?.input).toEqual({ Name: trailArn });
});

test('first trail CREATE reuses a verified CloudTrail service role', async () => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  f.listRoles.mockResolvedValueOnce({ Roles: [], IsTruncated: true, Marker: 'second-page' })
    .mockResolvedValueOnce({ Roles: [serviceRole], IsTruncated: false });
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(iamCommands(f)).toEqual([iamList, ['ListRolesCommand', { PathPrefix: serviceRolePath, Marker: 'second-page' }], iamGet]);
  expect(f.trace.map(event => event.operation)).toEqual([
    'archive-policy', 'archive-policy', 'ListRolesCommand', 'ListRolesCommand', 'GetRoleCommand',
    'trail-prepare', 'root-persist', 'trail-execute', 'root-persist', 'status',
  ]);
  expect(f.trusted.mock.invocationCallOrder[0]).toBeLessThan(f.iam.mock.invocationCallOrder[0]);
});

test('a coherent different role inside the IAM path prefix does not block first trail CREATE', async () => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  f.listRoles.mockResolvedValueOnce({ Roles: [otherRole], IsTruncated: false });
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet]);
  expect(f.trace.map(event => event.operation)).toContain('trail-prepare');
});

test.each([
  ['access denied', exception('AccessDenied'), /ListRoles.*unreadable/i],
  ['missing roles', { IsTruncated: false }, /ListRoles.*malformed/i],
  ['malformed role', { Roles: [null], IsTruncated: false }, /ListRoles.*malformed/i],
  ['malformed role name containing a slash', { Roles: [{ ...otherRole, Path: serviceRolePath, RoleName: 'additional/OtherRole' }], IsTruncated: false }, /ListRoles.*malformed/i],
  ['malformed role name exceeding 64 characters', { Roles: [{ ...otherRole, RoleName: 'a'.repeat(65),
    Arn: `arn:aws:iam::111111111111:role/aws-service-role/cloudtrail.amazonaws.com/additional/${'a'.repeat(65)}` }], IsTruncated: false }, /ListRoles.*malformed/i],
  ['missing completion flag', { Roles: [] }, /ListRoles.*malformed/i],
  ['malformed completion flag', { Roles: [], IsTruncated: 'false' }, /ListRoles.*malformed/i],
  ['missing marker', { Roles: [], IsTruncated: true }, /ListRoles.*pagination/i],
  ['invalid marker', { Roles: [], IsTruncated: true, Marker: ' ' }, /ListRoles.*pagination/i],
  ['marker on completed page', { Roles: [], IsTruncated: false, Marker: 'unexpected' }, /ListRoles.*pagination/i],
  ['repeated marker', { Roles: [], IsTruncated: true, Marker: 'repeated' }, /ListRoles.*pagination/i],
  ['wrong account', { Roles: [{ ...serviceRole, Arn: serviceRole.Arn!.replace('111111111111', '222222222222') }], IsTruncated: false }, /ListRoles.*identity/i],
  ['wrong path', { Roles: [{ ...serviceRole, Path: '/' }], IsTruncated: false }, /ListRoles.*identity/i],
  ['different name on the exact role ARN and path', { Roles: [{ ...serviceRole, RoleName: 'OtherRole' }], IsTruncated: false }, /ListRoles.*identity/i],
  ['different role with a foreign account', { Roles: [{ ...otherRole, Arn: otherRole.Arn!.replace('111111111111', '222222222222') }], IsTruncated: false }, /ListRoles.*identity/i],
  ['different role outside the path prefix', { Roles: [{ ...otherRole, Path: '/unrelated/', Arn: 'arn:aws:iam::111111111111:role/unrelated/OtherRole' }], IsTruncated: false }, /ListRoles.*identity/i],
] as const)('blocks trail CREATE without an IAM write on ListRoles %s', async (scenario, result, failure) => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  if (result instanceof Error) f.listRoles.mockRejectedValueOnce(result);
  else f.listRoles.mockResolvedValue(result);
  const error = await reconcileCloudTrail(enabled, f.deps).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(failure);
  expect((error as Error).message).not.toContain('sensitive AWS details');
  expect(iamCommands(f)).toEqual(scenario === 'repeated marker' ? [iamList, ['ListRolesCommand', { PathPrefix: serviceRolePath, Marker: 'repeated' }]] : [iamList]);
  expect(f.writes).toEqual([]);
});

test.each([
  ['create refusal', 'create', exception('InvalidInput'), /CreateServiceLinkedRole.*failed/i],
  ['mismatched create result', 'create', { Role: { ...serviceRole, RoleName: 'UnexpectedRole' } }, /CreateServiceLinkedRole.*identity/i],
  ['unreadable new role', 'after create', exception('ServiceFailure'), /GetRole.*unreadable/i],
  ['wrong new role', 'after create', { Role: { ...serviceRole, Path: '/' } }, /GetRole.*identity/i],
  ['unreadable existing role', 'reuse', exception('AccessDenied'), /GetRole.*unreadable/i],
  ['wrong existing role', 'reuse', { Role: { ...serviceRole, Arn: serviceRole.Arn!.replace('arn:aws:', 'arn:aws-cn:') } }, /GetRole.*identity/i],
] as const)('blocks trail CREATE after %s without further IAM attempts', async (_scenario, stage, result, failure) => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  if (stage === 'reuse') f.listRoles.mockResolvedValueOnce({ Roles: [serviceRole], IsTruncated: false });
  const mock = stage === 'create' ? f.createRole : f.getRole;
  if (result instanceof Error) mock.mockRejectedValue(result);
  else mock.mockResolvedValue(result);
  const error = await reconcileCloudTrail(enabled, f.deps).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(failure);
  expect((error as Error).message).not.toContain('sensitive AWS details');
  expect(iamCommands(f)).toEqual(stage === 'create' ? [iamList, iamCreate] : stage === 'reuse' ? [iamList, iamGet] : [iamList, iamCreate, iamGet]);
  expect(f.writes).toEqual([]);
});

test('trail ownership changing during IAM discovery blocks service role creation', async () => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  f.listRoles.mockImplementationOnce(async () => {
    f.getTrail.mockResolvedValue(settings);
    return { Roles: [], IsTruncated: false };
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/trail presence changed since preflight/);
  expect(iamCommands(f)).toEqual([iamList]);
  expect(f.writes).toEqual([]);
});

test('a new native CREATE review during IAM discovery invalidates the trail pin before an IAM write', async () => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  f.listRoles.mockImplementationOnce(async () => {
    f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
    return { Roles: [], IsTruncated: false };
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/receipt or native stack changed since preflight/);
  expect(iamCommands(f)).toEqual([iamList]);
  expect(f.writes).toEqual([]);
});

test('still rechecks exact trail absence before native CREATE after IAM verification', async () => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  f.getRole.mockImplementationOnce(async () => {
    f.getTrail.mockResolvedValue(settings);
    return { Role: serviceRole };
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/trail presence changed since preflight/);
  expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet]);
  expect(f.writes).toEqual([]);
});

test('a pending CREATE_FAILED trail is not repaired or allowed to touch IAM', async () => {
  const f = fixture();
  f.setTrail(f.trail.receipt, 'CREATE_FAILED');
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/pending CREATE stack is CREATE_FAILED/);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

test.each(['archive policy', 'trusted access'] as const)('does not touch IAM when %s verification fails before first CREATE', async prerequisite => {
  const f = fixture();
  f.setTrail(undefined, 'missing');
  if (prerequisite === 'archive policy') {
    f.s3.mockImplementationOnce(f.s3.getMockImplementation()!).mockResolvedValueOnce({ Policy: '{}' });
  } else {
    f.trusted.mockRejectedValueOnce(exception('AccessDeniedException'));
  }
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(prerequisite === 'archive policy' ? /archive bucket policy/ : /trusted access/);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

test.each(['late visibility', 'late visibility with SDK exception', 'persistent IAM denial'] as const)(
  'first trail CREATE bounds IAM readback after a successful create: %s', async scenario => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.setTrail(undefined, 'missing');
      const denied = scenario === 'persistent IAM denial';
      f.getRole.mockRejectedValue(exception('AccessDenied'));
      if (!denied) {
        const notFound = scenario === 'late visibility' ? exception('NoSuchEntity') :
          new NoSuchEntityException({ $metadata: {}, message: 'sensitive AWS details' });
        f.getRole.mockRejectedValueOnce(notFound).mockRejectedValueOnce(exception('AccessDenied'))
          .mockResolvedValueOnce({ Role: serviceRole });
      }
      const result = reconcileCloudTrail(enabled, f.deps).catch((reason: unknown) => reason);
      await vi.advanceTimersByTimeAsync(249);
      expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet]);
      expect(f.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet, iamGet]);
      await vi.advanceTimersByTimeAsync(499);
      expect(f.getRole).toHaveBeenCalledTimes(2);
      expect(f.writes).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet, iamGet, iamGet]);
      expect(vi.getTimerCount()).toBe(0);
      const actual = await result;
      if (denied) {
        expect(actual).toBeInstanceOf(Error);
        expect((actual as Error).message).toMatch(/GetRole.*unreadable/i);
        expect((actual as Error).message).not.toContain('sensitive AWS details');
        expect(f.writes).toEqual([]);
      } else {
        expect(actual).toBe('applied');
        const operations = f.trace.map(event => event.operation);
        expect(operations.lastIndexOf('GetRoleCommand')).toBeLessThan(operations.indexOf('trail-prepare'));
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

test('pending review becoming live after initial absence check blocks the first archive write', async () => {
  const f = fixture();
  f.clearArchiveStack();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  f.s3.mockImplementationOnce(async () => {
    f.setTrail(f.trail.receipt, 'CREATE_COMPLETE');
    throw exception('NoSuchBucket');
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
  expect(f.state.trail).toEqual(f.trail.receipt);
});

test('a pending change set starting execution blocks the first write even while its stack still reports REVIEW', async () => {
  const f = fixture();
  f.clearArchiveStack();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  f.s3.mockImplementationOnce(async () => {
    f.startReviewExecution();
    throw exception('NoSuchBucket');
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
});

test('rechecks the trail after the archive native read and before preparing the archive CREATE', async () => {
  const f = fixture();
  f.clearArchiveStack();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  const readArchiveStack = f.archiveCfn.getMockImplementation()!;
  f.archiveCfn.mockImplementationOnce(readArchiveStack).mockImplementationOnce(async command => {
    f.setTrail(f.trail.receipt, 'CREATE_COMPLETE');
    return readArchiveStack(command);
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
});

test.each([false, true])('pending review becoming live during trust read cannot be trusted or promoted (trust was ready: %s)', async ready => {
  const f = fixture();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  f.trusted.mockImplementationOnce(async () => {
    f.setTrail(f.trail.receipt, 'CREATE_COMPLETE');
    // The exact trail endpoint can lag CloudFormation. The native phase still must not be promoted.
    f.getTrail.mockRejectedValue(exception('TrailNotFoundException'));
    return { EnabledServicePrincipals: ready ? [{ ServicePrincipal: 'cloudtrail.amazonaws.com' }] : [] };
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
  expect(f.getStatus).not.toHaveBeenCalled();
  expect(f.state.trail).toEqual(f.trail.receipt);
});

test('replacing the checked receipt without changing the native CREATE review cannot execute', async () => {
  const f = fixture();
  const replaced = { ...f.trail.receipt, lastApplyStartedAt: '2026-12-18T12:00:01.000Z' };
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  f.trusted.mockImplementationOnce(async () => {
    f.setTrail(replaced, 'REVIEW_IN_PROGRESS');
    return { EnabledServicePrincipals: [{ ServicePrincipal: 'cloudtrail.amazonaws.com' }] };
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
  expect(f.state.trail).toEqual(replaced);
});

test('the exact trail becoming live just before execution blocks a still-available pending CREATE', async () => {
  const f = fixture();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  const nativeRead = f.managementCfn.getMockImplementation()!;
  let described = 0;
  f.managementCfn.mockImplementation(async command => {
    if (command.constructor.name === 'DescribeStacksCommand' && ++described === 2) f.getTrail.mockResolvedValue(settings);
    return nativeRead(command);
  });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/changed.*preflight/i);
  expect(f.writes).toEqual([]);
});

test('an unchanged run reads exact native stack IDs, exact home ARN and exact archive policy only', async () => {
  const f = fixture();
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('unchanged');
  for (const [cfn, { stackId }] of [[f.managementCfn, f.trail], [f.archiveCfn, f.archive]] as const) {
    expect(cfn.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input.StackName])).toEqual([
      ['DescribeStacksCommand', stackId], ['GetTemplateCommand', stackId], ['ListStackResourcesCommand', stackId],
      ['DescribeStacksCommand', stackId], ['GetTemplateCommand', stackId], ['ListStackResourcesCommand', stackId],
    ]);
  }
  expect(f.ct.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input])).toEqual([
    ['GetTrailCommand', { Name: trailArn }], ['GetTrailStatusCommand', { Name: trailArn }],
    ['GetTrailCommand', { Name: trailArn }], ['GetEventSelectorsCommand', { TrailName: trailArn }],
  ]);
  expect(f.ct.mock.calls.find(([cmd]) => cmd.constructor.name === 'GetTrailStatusCommand')?.[1]?.abortSignal).toBeInstanceOf(AbortSignal);
  expect(f.s3.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input])).toEqual([
    ['GetBucketPolicyCommand', { Bucket: bucket, ExpectedBucketOwner: '222222222222' }],
    ['GetBucketPolicyCommand', { Bucket: bucket, ExpectedBucketOwner: '222222222222' }],
  ]);
  expect(f.org.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(['DescribeOrganizationCommand', 'ListAWSServiceAccessForOrganizationCommand']);
  expect(f.iam).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
});

test('new SDK clients dispatch only in the verified home Region, with one status attempt', async () => {
  const f = fixture();
  const observed: [string, string, number?][] = [];
  const ct = vi.spyOn(CloudTrailClient.prototype, 'send').mockImplementation((async function (this: CloudTrailClient,
    ...args: Parameters<typeof f.ct>) {
    observed.push([args[0].constructor.name, await this.config.region(), await this.config.maxAttempts()]);
    return f.ct(...args);
  }) as typeof CloudTrailClient.prototype.send);
  const s3 = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async function (this: S3Client, ...args: Parameters<typeof f.s3>) {
    observed.push([args[0].constructor.name, await this.config.region()]);
    return f.s3(...args);
  }) as typeof S3Client.prototype.send);
  try {
    const credentials = { accessKeyId: 'offline-key', secretAccessKey: 'offline-secret' };
    const deps = createCloudTrailAwsAdapter({ ...f.options,
      management: { ...f.options.management, cloudTrail: { credentials } }, archive: { ...f.options.archive, s3: { credentials } } });
    await expect(reconcileCloudTrail(enabled, deps)).resolves.toBe('unchanged');
    expect(observed).toEqual([
      ['GetTrailCommand', 'us-west-2', 1], ['GetBucketPolicyCommand', 'us-west-2'], ['GetTrailStatusCommand', 'us-west-2', 1],
      ['GetTrailCommand', 'us-west-2', 1], ['GetEventSelectorsCommand', 'us-west-2', 1], ['GetBucketPolicyCommand', 'us-west-2'],
    ]);
  } finally {
    ct.mockRestore();
    s3.mockRestore();
  }
});

test('status deadline aborts one stalled call even before the sender observes its abort signal', async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    f.getStatus.mockImplementationOnce(() => new Promise(() => {}));
    const assertion = expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow('status-unreadable');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.getStatus).toHaveBeenCalledTimes(1);
    expect(f.ct.mock.calls.find(([cmd]) => cmd.constructor.name === 'GetTrailStatusCommand')?.[1]?.abortSignal?.aborted).toBe(true);
    await assertion;
    expect(f.writes).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('trusted access checks all pages and enables only the CloudTrail principal if it is absent', async () => {
  const f = fixture();
  f.trusted.mockResolvedValueOnce({ NextToken: 'remaining' }).mockResolvedValueOnce({ EnabledServicePrincipals: [{ ServicePrincipal: 'other.amazonaws.com' }] });
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(f.org.mock.calls.map(([cmd]) => [cmd.constructor.name, cmd.input])).toEqual([
    ['DescribeOrganizationCommand', {}], ['ListAWSServiceAccessForOrganizationCommand', {}],
    ['ListAWSServiceAccessForOrganizationCommand', { NextToken: 'remaining' }],
    ['EnableAWSServiceAccessCommand', { ServicePrincipal: 'cloudtrail.amazonaws.com' }],
  ]);
  expect(f.writes).toEqual(['enable']);
});

test.each([
  { ...organization, FeatureSet: 'CONSOLIDATED_BILLING' },
  { ...organization, MasterAccountId: '222222222222' },
  { ...organization, Id: 'o-zzzzzzzzzz' },
])('rejects an unready or mismatched organization before touching either account: %j', async (actual) => {
  const f = fixture(false);
  f.describeOrganization.mockResolvedValueOnce(actual);
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/organization/i);
  expect([...f.writes, ...f.managementCfn.mock.calls, ...f.archiveCfn.mock.calls, ...f.ct.mock.calls, ...f.s3.mock.calls]).toEqual([]);
});

test.each(['foreign stack', 'foreign trail', 'missing owned stack', 'missing owned trail', 'wrong home Region', 'stopped owned trail'] as const)(
  'blocks %s before any feature mutation', async (scenario) => {
    const f = fixture();
    switch (scenario) {
      case 'foreign stack': f.setTrail(undefined); break;
      case 'foreign trail': f.setTrail(undefined, 'missing'); f.getTrail.mockResolvedValueOnce(settings); break;
      case 'missing owned stack': f.setTrail(f.trail.owned, 'missing'); break;
      case 'missing owned trail': f.getTrail.mockRejectedValueOnce(exception('TrailNotFoundException')); break;
      case 'wrong home Region': f.getTrail.mockResolvedValueOnce({ ...settings, HomeRegion: 'us-east-1' }); break;
      case 'stopped owned trail': f.getStatus.mockResolvedValueOnce({ IsLogging: false }); break;
    }
    await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/recovery|required|not-logging/i);
    expect(f.writes).toEqual([]);
    expect(f.org.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual(['DescribeOrganizationCommand']);
  },
);

test.each(['NoSuchBucketPolicy', 'AccessDenied', 'policy exists'])('unrecorded archive is not free to claim when exact policy check finds %s', async (kind) => {
  const f = fixture();
  f.clearArchiveStack();
  if (kind === 'policy exists') f.s3.mockResolvedValueOnce({ Policy: '{}' });
  else f.s3.mockRejectedValueOnce(exception(kind));
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/archive.*recovery/i);
  expect(f.writes).toEqual([]);
});

test('exact pending CREATE review is preflighted, executed only after archive policy, and then status is checked once', async () => {
  const f = fixture();
  f.setTrail(f.trail.receipt, 'REVIEW_IN_PROGRESS');
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(f.writes).toEqual(['execute', 'persist']);
  expect(iamCommands(f)).toEqual([iamList, iamCreate, iamGet]);
  expect(f.trace.map(event => event.operation)).toEqual([
    'archive-policy', 'archive-policy', 'ListRolesCommand', 'CreateServiceLinkedRoleCommand', 'GetRoleCommand',
    'trail-execute', 'root-persist', 'status',
  ]);
  expect(f.state.trail).toEqual(f.trail.owned);
  const results = f.managementCfn.mock.calls.map(([cmd], i) => [cmd, f.managementCfn.mock.invocationCallOrder[i]] as const);
  const changeSetRead = results.find(([cmd]) => cmd.constructor.name === 'DescribeChangeSetCommand');
  expect(changeSetRead?.[0].input).toEqual({ StackName: f.trail.stackId, ChangeSetName: f.trail.receipt.createChangeSetId });
  expect(changeSetRead![1]).toBeLessThan(f.s3.mock.invocationCallOrder.at(-1)!);
  expect(results.find(([cmd]) => cmd.constructor.name === 'ExecuteChangeSetCommand')![1]).toBeGreaterThan(f.s3.mock.invocationCallOrder.at(-1)!);
  expect(f.getStatus).toHaveBeenCalledTimes(1);
});

test('completed pending CREATE is promoted only after exact status precheck and read again after promotion', async () => {
  const f = fixture();
  f.setTrail(f.trail.receipt);
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('applied');
  expect(f.writes).toEqual(['persist']);
  expect(f.state.trail).toEqual(f.trail.owned);
  expect(f.getStatus).toHaveBeenCalledTimes(2);
});

test('stopped completed pending CREATE cannot promote ownership or mutate archive', async () => {
  const f = fixture();
  f.setTrail(f.trail.receipt);
  f.getStatus.mockResolvedValueOnce({ IsLogging: false });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow('not-logging');
  expect(f.writes).toEqual([]);
  expect(f.state.trail).toEqual(f.trail.receipt);
});

test.each(['REVIEW_IN_PROGRESS', 'CREATE_COMPLETE'] as const)('rejects a pending %s change-set ID mismatch before writes', async (stage) => {
  const f = fixture();
  f.setTrail(f.trail.receipt, stage);
  f.breakChangeSetId();
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/change set identity mismatch/);
  expect(f.writes).toEqual([]);
  expect(f.getStatus).not.toHaveBeenCalled();
});

test.each([
  { EventSelectors: [{ ...selectors[0], DataResources: [{ Type: 'AWS::S3::Object', Values: ['sensitive-contents'] }] }] },
  { EventSelectors: [{ ...selectors[0], IncludeManagementEvents: false }] },
  { EventSelectors: [{ ...selectors[0], ReadWriteType: 'WriteOnly' }] },
  { EventSelectors: [{ ...selectors[0], ExcludeManagementEventSources: ['kms.amazonaws.com'] }] },
  { EventSelectors: selectors, AdvancedEventSelectors: [{ Name: 'sensitive-contents' }] },
  { EventSelectors: selectors, TrailARN: `${trailArn}Other` },
] as const)('fails closed on settings drift without printing the selector: %#', async (actual) => {
  const f = fixture();
  // AWS always includes the trail ARN in a successful response.
  f.getSelectors.mockResolvedValueOnce({ TrailARN: trailArn, ...structuredClone(actual) } as Awaited<ReturnType<typeof f.getSelectors>>);
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/trail-settings-unverified/);
  expect(f.writes).toEqual([]);
  expect(JSON.stringify(f.report.mock.calls)).not.toContain('sensitive-contents');
});

test.each([{ S3KeyPrefix: 'unapproved-prefix' }, { KmsKeyId: 'unexpected-key' }, { IsOrganizationTrail: false }, { HasInsightSelectors: true }])(
  'rejects an owned trail with unapproved live settings: %j', async drift => {
    const f = fixture();
    f.getTrail.mockResolvedValue({ ...settings, ...drift });
    await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/trail-settings-unverified/);
    expect(f.writes).toEqual([]);
  },
);

test('fails closed without logging bucket policy text when the live archive policy differs', async () => {
  const f = fixture();
  f.s3.mockResolvedValue({ Policy: '{"Statement":[{"Sid":"sensitive-contents"}]}' });
  await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/archive bucket policy (does not match|mismatch)/i);
  expect(f.writes).toEqual([]);
  expect(JSON.stringify(f.report.mock.calls)).not.toContain('sensitive-contents');
});

// S3's observed GetBucketPolicy representation differs only at these two values.
function archivePolicyAsReturnedByS3(f: ReturnType<typeof fixture>, principalArn: string) {
  const policy = structuredClone(f.archive.template.Resources.AuditBucketPolicy.Properties?.PolicyDocument) as {
    Statement: { Sid: string; Condition?: { ArnNotLike?: Record<string, string | string[]> } }[];
  };
  for (const sid of ['DenyArchiveObjectReads', 'DenyArchiveListingsAndExports']) {
    policy.Statement.find(statement => statement.Sid === sid)!.Condition!.ArnNotLike!['aws:PrincipalArn'] = principalArn;
  }
  return policy;
}

const s3AdminArn = 'arn:aws:iam::222222222222:role/aws-reserved/sso.amazonaws.com/eu-west-1/AWSReservedSSO_OrganizationAdmin_????????????????';

test('accepts S3 singleton admin conditions without updating the owned archive', async () => {
  const f = fixture();
  f.s3.mockResolvedValue({ Policy: JSON.stringify(archivePolicyAsReturnedByS3(f, s3AdminArn)) });
  await expect(reconcileCloudTrail(enabled, f.deps)).resolves.toBe('unchanged');
  expect(f.writes).toEqual([]);
});

test.each(['changed admin ARN', 'missing deny', 'changed multi-principal condition'] as const)(
  'rejects a normalized live archive policy with %s', async drift => {
    const f = fixture();
    const policy = archivePolicyAsReturnedByS3(f, drift === 'changed admin ARN' ? s3AdminArn.replace('222222222222', '333333333333') : s3AdminArn);
    if (drift === 'missing deny') policy.Statement = policy.Statement.filter(s => s.Sid !== 'DenyArchiveObjectReads');
    if (drift === 'changed multi-principal condition') {
      policy.Statement.find(s => s.Sid === 'DenyArchiveListings')!.Condition!.ArnNotLike!['aws:PrincipalArn'] = s3AdminArn;
    }
    f.s3.mockResolvedValue({ Policy: JSON.stringify(policy) });
    await expect(reconcileCloudTrail(enabled, f.deps)).rejects.toThrow(/archive bucket policy does not match/);
    expect(f.writes).toEqual([]);
  },
);
