import { expect, test, vi } from 'vitest';
import type { Change, CreateChangeSetInput, DescribeChangeSetInput, DescribeChangeSetOutput, ExecuteChangeSetInput } from '@aws-sdk/client-cloudformation';
import { applyOwnedCloudTrailStack as apply, type CloudTrailNativeDeps, type CloudTrailNativeStack, type CloudTrailStackIntent } from '../lib/cloudtrail/native-deploy.js';
import type { CloudTrailOwnershipState } from '../lib/cloudtrail/ownership.js';
import { cloudTrailNames } from '../lib/cloudtrail/names.js';
import { renderArchiveTemplate, renderTrailTemplate } from '../lib/cloudtrail/templates.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';

const target = { partition: 'aws', organizationId: 'o-abcdefghij', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2' };
const names = cloudTrailNames(target);
const installationId = 'org-forge:111111111111:o-abcdefghij';
const startedAt = '2026-12-18T12:00:00.000Z';
const initialRoot = '0'.repeat(64);
const oldRevision = 'a'.repeat(40);
const newRevision = 'b'.repeat(40);

const archive: CloudTrailStackIntent = { kind: 'archive', accountId: target.orgInfraAccountId, region: target.homeRegion,
  stackName: names.archiveStack, installationId, revision: oldRevision, template: renderArchiveTemplate(target, 180),
  logicalResourceId: 'AuditBucket', expectedPhysicalId: names.bucket, expectedOutput: { key: 'BucketName', value: names.bucket } };
const trail: CloudTrailStackIntent = { ...archive, kind: 'trail', accountId: target.managementAccountId, stackName: names.trailStack,
  template: renderTrailTemplate(target), logicalResourceId: 'OrganizationTrail', expectedPhysicalId: 'OrgForgeOrganizationTrail',
  expectedOutput: { key: 'TrailArn', value: 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail' } };

function fixture(intent = archive) {
  const prefix = `arn:aws:cloudformation:${intent.region}:${intent.accountId}`;
  const stackId = `${prefix}:stack/${intent.stackName}/stack-1`;
  let createId = `${prefix}:changeSet/org-forge-create/cs-1`;
  let updateId = `${prefix}:changeSet/org-forge-update/cs-2`;
  const pending = { state: 'pending' as const, accountId: intent.accountId, region: intent.region, stackId,
    createChangeSetId: createId, revision: oldRevision, templateFingerprint: templateFingerprint(intent.template), lastApplyStartedAt: startedAt };
  const owned = { ...pending, state: 'owned' as const, physicalId: intent.expectedPhysicalId };
  const tags = [{ Key: 'org-forge:installation', Value: installationId }];
  const complete: CloudTrailNativeStack = { stackName: intent.stackName, stackId, status: 'CREATE_COMPLETE',
    tags: Object.fromEntries(tags.map(t => [t.Key, t.Value])), template: intent.template,
    outputs: { [intent.expectedOutput!.key]: intent.expectedOutput!.value },
    physicalIds: { [intent.logicalResourceId]: intent.expectedPhysicalId, ...(intent.kind === 'archive' ? { AuditBucketPolicy: names.bucket } : {}) } };
  const review: CloudTrailNativeStack = { stackName: intent.stackName, stackId, status: 'REVIEW_IN_PROGRESS', tags: {} };
  const inputChanges: Change[] = Object.entries(intent.template.Resources).map(([LogicalResourceId, resource]) => ({
    Type: 'Resource', ResourceChange: { Action: 'Add', LogicalResourceId, ResourceType: resource.Type },
  }));
  let stack: CloudTrailNativeStack | null = null;
  let proposed = intent.template;
  let state: CloudTrailOwnershipState | undefined;
  let rootFingerprint = initialRoot;
  let changeSetId = createId;
  let executed = false;
  const createChangeSet = vi.fn(async (request: CreateChangeSetInput) => {
    if (request.ChangeSetType === 'CREATE') {
      createId = `${prefix}:changeSet/${request.ChangeSetName}/cs-1`;
      pending.createChangeSetId = owned.createChangeSetId = createId;
    } else {
      updateId = `${prefix}:changeSet/${request.ChangeSetName}/cs-2`;
    }
    changeSetId = request.ChangeSetType === 'CREATE' ? createId : updateId;
    executed = false;
    proposed = JSON.parse(request.TemplateBody!);
    if (request.ChangeSetType === 'CREATE') stack = review;
    return { Id: changeSetId, StackId: stackId };
  });
  const describeChangeSet = vi.fn(async (_request: DescribeChangeSetInput): Promise<Omit<DescribeChangeSetOutput, '$metadata'>> => ({
    StackId: stackId, StackName: intent.stackName, ChangeSetId: changeSetId, Status: 'CREATE_COMPLETE',
    ExecutionStatus: executed ? 'EXECUTE_COMPLETE' : 'AVAILABLE', Tags: changeSetId === createId ? tags : undefined,
    Changes: changeSetId === createId ? inputChanges : [{ Type: 'Resource', ResourceChange: { Action: 'Modify',
      LogicalResourceId: intent.logicalResourceId, PhysicalResourceId: intent.expectedPhysicalId,
      ResourceType: intent.template.Resources[intent.logicalResourceId].Type, Replacement: 'False' } }],
  }));
  const executeChangeSet = vi.fn(async (request: ExecuteChangeSetInput) => {
    if (request.ChangeSetName === createId) expect(state?.[intent.kind]).toEqual(pending);
    executed = true;
    stack = { ...complete, template: proposed, status: request.ChangeSetName === updateId ? 'UPDATE_COMPLETE' : 'CREATE_COMPLETE' };
  });
  const persistOwnership = vi.fn(async (expected: string, next: CloudTrailOwnershipState) => {
    if (expected !== rootFingerprint) throw new Error('stale root fingerprint');
    state = structuredClone(next);
    rootFingerprint = (Number(rootFingerprint[0]) + 1).toString().repeat(64);
  });
  const deps: CloudTrailNativeDeps = { readOwnership: async () => ({ rootFingerprint, state }), persistOwnership,
    driver: { readStack: vi.fn(async (id: string) => {
      expect([intent.stackName, stackId]).toContain(id);
      return stack;
    }), createChangeSet, describeChangeSet, executeChangeSet, readChangeSetTemplate: vi.fn(async () => proposed) },
    now: () => new Date(startedAt), sleep: async () => {},
  };
  return { deps, createChangeSet, describeChangeSet, executeChangeSet, persistOwnership, complete, review, pending, owned, stackId,
    get createId() { return createId; }, get updateId() { return updateId; },
    record: (next: typeof pending | typeof owned) => { state = { [intent.kind]: next }; },
    stack: (next: CloudTrailNativeStack | null) => { stack = next; },
    executed: () => { executed = true; }, staleRoot: () => { rootFingerprint = '9'.repeat(64); },
  };
}

test.each([archive, trail])('records exact $kind CREATE IDs before execute and promotes both native identity and output', async (intent) => {
  const f = fixture(intent);
  const result = await apply(intent, f.deps);
  expect(f.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ StackName: intent.stackName, ChangeSetType: 'CREATE',
    Tags: [{ Key: 'org-forge:installation', Value: installationId }] }));
  expect(f.createChangeSet.mock.calls[0][0]).not.toHaveProperty('RoleARN');
  expect(f.persistOwnership.mock.calls).toEqual([[initialRoot, { [intent.kind]: f.pending }], ['1'.repeat(64), { [intent.kind]: f.owned }]]);
  expect(f.executeChangeSet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ StackName: f.stackId, ChangeSetName: f.createId }));
  expect(result).toEqual({ stackId: f.stackId, physicalId: intent.expectedPhysicalId, changed: true, lastApplyStartedAt: startedAt });
});

test.each(['CREATE', 'UPDATE'])('requires explicit TrailArn proof before preparing a trail %s', async (operation) => {
  const f = fixture(trail);
  const intent = { ...trail, expectedOutput: undefined };
  if (operation === 'UPDATE') {
    f.record(f.owned);
    f.stack(f.complete);
    intent.template = { ...trail.template, Description: 'Changed template' };
  }
  await expect(apply(intent, f.deps)).rejects.toThrow(/TrailArn/);
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test.each([
  ['foreign partition', 'arn:aws-us-gov:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrail'],
  ['foreign Region', 'arn:aws:cloudtrail:us-east-1:111111111111:trail/OrgForgeOrganizationTrail'],
  ['foreign account', 'arn:aws:cloudtrail:us-west-2:222222222222:trail/OrgForgeOrganizationTrail'],
  ['lookalike trail name', 'arn:aws:cloudtrail:us-west-2:111111111111:trail/OrgForgeOrganizationTrailOther'],
])('rejects a caller-supplied TrailArn with %s before preparation', async (_label, value) => {
  const intent = { ...trail, expectedOutput: { key: 'TrailArn', value } };
  const f = fixture(intent);
  await expect(apply(intent, f.deps)).rejects.toThrow(/TrailArn/);
  expect(f.createChangeSet).not.toHaveBeenCalled();
});

test.each([
  ['literal ARN', 'TrailArn', trail.expectedOutput!.value],
  ['another resource', 'TrailArn', { 'Fn::GetAtt': ['OtherTrail', 'Arn'] }],
  ['another attribute', 'TrailArn', { 'Fn::GetAtt': ['OrganizationTrail', 'TrailName'] }],
  ['alternate output key', 'OtherArn', { 'Fn::GetAtt': ['OrganizationTrail', 'Arn'] }],
])('rejects a trail intent with %s instead of the pinned TrailArn binding', async (_label, key, Value) => {
  const intent = { ...trail, expectedOutput: { key, value: trail.expectedOutput!.value },
    template: { ...trail.template, Outputs: { ...trail.template.Outputs, [key]: { Value } } } };
  const f = fixture(intent);
  await expect(apply(intent, f.deps)).rejects.toThrow(/TrailArn/);
  expect(f.createChangeSet).not.toHaveBeenCalled();
});

test('an exact ARN value without the native TrailArn binding does not prove an owned trail', async () => {
  const f = fixture(trail);
  f.record(f.owned);
  f.stack({ ...f.complete, template: { ...trail.template, Outputs: { TrailArn: { Value: trail.expectedOutput!.value } } } });
  await expect(apply(trail, f.deps)).rejects.toThrow(/TrailArn/);
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test.each([['archive output', archive, 'outputs'], ['trail ARN', trail, 'outputs'], ['trail primary identifier', trail, 'physicalIds']] as const)(
  'does not promote with an incorrect %s', async (_label, intent, key) => {
    const f = fixture(intent);
    f.record(f.pending);
    f.stack({ ...f.complete, [key]: key === 'outputs' ? { [intent.expectedOutput!.key]: 'foreign' } : { [intent.logicalResourceId]: names.trailArn } });
    f.executed();
    await expect(apply(intent, f.deps)).rejects.toThrow(/physical|output/);
    expect(f.persistOwnership).not.toHaveBeenCalled();
    expect(f.executeChangeSet).not.toHaveBeenCalled();
  });

test('a failed fingerprint precondition leaves a review stack unexecuted', async () => {
  const f = fixture();
  const create = f.createChangeSet.getMockImplementation()!;
  f.createChangeSet.mockImplementation(async (request) => { const result = await create(request); f.staleRoot(); return result; });
  await expect(apply(archive, f.deps)).rejects.toThrow(/stale root/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('does not execute if the root changes after preparing the pinned set', async () => {
  const f = fixture();
  const read = f.deps.driver.readChangeSetTemplate;
  vi.mocked(read).mockImplementation(async () => { f.staleRoot(); return archive.template; });
  await expect(apply(archive, f.deps)).rejects.toThrow(/fingerprint|checkpoint/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test.each([
  ['unrecorded review', (f: ReturnType<typeof fixture>) => f.stack(f.review)],
  ['unrecorded completed stack', (f: ReturnType<typeof fixture>) => f.stack(f.complete)],
  ['missing owned stack', (f: ReturnType<typeof fixture>) => f.record(f.owned)],
  ['missing recorded review', (f: ReturnType<typeof fixture>) => f.record(f.pending)],
  ['lookalike stack ARN', (f: ReturnType<typeof fixture>) => { f.record(f.owned); f.stack({ ...f.complete, stackId: `${f.stackId}-other` }); }],
  ['missing installation tag', (f: ReturnType<typeof fixture>) => { f.record(f.owned); f.stack({ ...f.complete, tags: {} }); }],
  ['foreign RoleARN', (f: ReturnType<typeof fixture>) => { f.record(f.owned); f.stack({ ...f.complete, roleArn: 'arn:aws:iam::222222222222:role/other' }); }],
] as const)('%s requires recovery, not create/adopt/execute', async (_label, setup) => {
  const f = fixture();
  setup(f);
  await expect(apply(archive, f.deps)).rejects.toThrow(/recovery/i);
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('a CREATE response must contain a stack ARN in the exact reserved namespace', async () => {
  const f = fixture();
  f.createChangeSet.mockResolvedValueOnce({ Id: f.createId, StackId: f.stackId.replace('/OrgForgeCloudTrailArchiveStack/', '/OrgForgeCloudTrailArchiveStackOther/') });
  await expect(apply(archive, f.deps)).rejects.toThrow(/identity/);
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test.each([
  ['different change-set ID', { ChangeSetId: 'arn:aws:cloudformation:us-west-2:222222222222:changeSet/another/another' }],
  ['different stack ID', { StackId: 'arn:aws:cloudformation:us-west-2:222222222222:stack/OrgForgeCloudTrailArchiveStack/lookalike' }],
  ['wrong installation tag', { Tags: [{ Key: 'org-forge:installation', Value: 'foreign' }] }],
  ['failed preparation', { Status: 'FAILED', StatusReason: 'The submitted information did not contain changes.' }],
] satisfies [string, Partial<DescribeChangeSetOutput>][])('prepared CREATE with %s cannot execute', async (_label, overrides) => {
  const f = fixture();
  const original = f.describeChangeSet.getMockImplementation()!;
  f.describeChangeSet.mockImplementation(async (request) => ({ ...await original(request), ...structuredClone(overrides) }));
  await expect(apply(archive, f.deps)).rejects.toThrow(/change set/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('verifies the original template of the exact ready change set', async () => {
  const f = fixture();
  vi.mocked(f.deps.driver.readChangeSetTemplate).mockResolvedValueOnce(renderArchiveTemplate(target, 90));
  await expect(apply(archive, f.deps)).rejects.toThrow(/template/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('a recorded unexecuted CREATE resumes only the same approval and exact template', async () => {
  const f = fixture();
  f.record(f.pending);
  f.stack(f.review);
  await expect(apply({ ...archive, revision: newRevision }, f.deps)).rejects.toThrow(/revision/);
  await expect(apply({ ...archive, template: renderArchiveTemplate(target, 90) }, f.deps)).rejects.toThrow(/template/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(await apply(archive, f.deps)).toMatchObject({ changed: true, lastApplyStartedAt: startedAt });
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.executeChangeSet).toHaveBeenCalledOnce();
});

test('recovers an exact completed CREATE read-only on a different revision of the same template', async () => {
  const f = fixture();
  f.record(f.pending);
  f.stack(f.complete);
  f.executed();
  expect(await apply({ ...archive, revision: newRevision }, f.deps))
    .toEqual({ stackId: f.stackId, physicalId: names.bucket, changed: false, lastApplyStartedAt: startedAt });
  expect(f.persistOwnership).toHaveBeenCalledExactlyOnceWith(initialRoot, { archive: f.owned });
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('an exact stack and template do not prove the recorded CREATE executed', async () => {
  const f = fixture();
  f.record(f.pending);
  f.stack(f.complete);
  await expect(apply(archive, f.deps)).rejects.toThrow(/change set/);
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('an exact owned template is a read-only no-op', async () => {
  const f = fixture(trail);
  f.record(f.owned);
  f.stack(f.complete);
  expect(await apply({ ...trail, revision: newRevision }, f.deps)).toEqual({ stackId: f.stackId, physicalId: names.trailName,
    changed: false, lastApplyStartedAt: startedAt });
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.persistOwnership).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

const update = { ...archive, template: renderArchiveTemplate(target, 90), revision: newRevision };
test('promotes an exact completed older CREATE but requires an approved retry for a changed template', async () => {
  const f = fixture();
  f.record(f.pending);
  f.stack(f.complete);
  f.executed();
  await expect(apply(update, f.deps)).rejects.toThrow(/retry the approved run/);
  expect(await f.deps.readOwnership()).toMatchObject({ state: { archive: f.owned } });
  expect(f.createChangeSet).not.toHaveBeenCalled();
  expect(f.executeChangeSet).not.toHaveBeenCalled();

  // The next run follows ordinary owned UPDATE and retains the original activation.
  await expect(apply(update, f.deps)).resolves.toMatchObject({ changed: true, lastApplyStartedAt: startedAt });
  expect(f.createChangeSet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ StackName: f.stackId, ChangeSetType: 'UPDATE' }));
  expect(f.executeChangeSet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ StackName: f.stackId, ChangeSetName: f.updateId }));
});

test('updates in place by exact native ARNs without overwriting activation provenance', async () => {
  const f = fixture();
  f.record(f.owned);
  f.stack(f.complete);
  expect(await apply(update, f.deps)).toEqual({ stackId: f.stackId, physicalId: names.bucket, changed: true, lastApplyStartedAt: startedAt });
  expect(f.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ StackName: f.stackId, ChangeSetType: 'UPDATE' }));
  expect(f.createChangeSet.mock.calls[0][0]).not.toHaveProperty('RoleARN');
  expect(f.executeChangeSet).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ StackName: f.stackId, ChangeSetName: f.updateId }));
  expect(f.persistOwnership).not.toHaveBeenCalled();
});

test('waits past a stale UPDATE_COMPLETE observation from before this execution', async () => {
  const f = fixture();
  f.record(f.owned);
  const prior = { ...f.complete, status: 'UPDATE_COMPLETE' };
  f.stack(prior);
  const perform = f.executeChangeSet.getMockImplementation()!;
  f.executeChangeSet.mockImplementationOnce(async (request) => {
    await perform(request);
    vi.mocked(f.deps.driver.readStack).mockResolvedValueOnce(prior);
  });
  await expect(apply(update, f.deps)).resolves.toMatchObject({ changed: true, lastApplyStartedAt: startedAt });
});

test('fails promptly when observed UPDATE progress returns to the baseline rollback state', async () => {
  const f = fixture();
  f.record(f.owned);
  const prior = { ...f.complete, status: 'UPDATE_ROLLBACK_COMPLETE' };
  f.stack(prior);
  const sleep = vi.fn(async () => {});
  f.deps.sleep = sleep;
  f.executeChangeSet.mockImplementationOnce(async () => {
    vi.mocked(f.deps.driver.readStack)
      .mockResolvedValueOnce(prior)
      .mockResolvedValueOnce({ stackId: prior.stackId, stackName: prior.stackName, tags: prior.tags, status: 'UPDATE_IN_PROGRESS' });
  });
  await expect(apply(update, f.deps)).rejects.toThrow(/UPDATE_ROLLBACK_COMPLETE/);
  expect(sleep).toHaveBeenCalledTimes(2);
});

test.each([{ Action: 'Remove' }, { Action: 'Modify', Replacement: 'True' }, { Action: 'Modify', Replacement: 'Conditional' },
  { Action: 'Modify', Replacement: 'False', PhysicalResourceId: 'different' }] as const)(
  'refuses unsafe changes on a later UPDATE page: %j', async (unsafe) => {
    const f = fixture();
    f.record(f.owned);
    f.stack(f.complete);
    const describe = f.describeChangeSet.getMockImplementation()!;
    f.describeChangeSet.mockImplementation(async (request) => {
      const page = await describe(request);
      return request.NextToken ? { ...page, Changes: [{ Type: 'Resource', ResourceChange: { LogicalResourceId: 'AuditBucketPolicy',
        ResourceType: 'AWS::S3::BucketPolicy', PhysicalResourceId: names.bucket, ...unsafe } }] } : { ...page, NextToken: 'next' };
    });
    await expect(apply(update, f.deps)).rejects.toThrow(/unsafe change set/);
    expect(f.describeChangeSet).toHaveBeenCalledWith(expect.objectContaining({ NextToken: 'next' }));
    expect(f.executeChangeSet).not.toHaveBeenCalled();
  });

test('refuses to execute an incomplete paginated change set', async () => {
  const f = fixture();
  f.record(f.owned);
  f.stack(f.complete);
  const describe = f.describeChangeSet.getMockImplementation()!;
  f.describeChangeSet.mockImplementation(async (request) => ({ ...await describe(request), Changes: [], NextToken: 'repeat' }));
  await expect(apply(update, f.deps)).rejects.toThrow(/pagination/);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});

test('does not wait indefinitely for a preparing change set', async () => {
  const f = fixture();
  const describe = f.describeChangeSet.getMockImplementation()!;
  f.describeChangeSet.mockImplementation(async (request) => ({ ...await describe(request), Status: 'CREATE_IN_PROGRESS', ExecutionStatus: 'UNAVAILABLE' }));
  await expect(apply(archive, f.deps)).rejects.toThrow(/timed out/);
  expect(f.describeChangeSet.mock.calls.length).toBeLessThan(200);
  expect(f.executeChangeSet).not.toHaveBeenCalled();
});
