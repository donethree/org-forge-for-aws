import { describe, expect, test, vi } from 'vitest';
import * as runtime from '../lib/project-access/handler.cjs';
import type { ProjectAccessPlanV1 } from '../lib/project-access/model.cjs';

const plan: ProjectAccessPlanV1 = { version: 1, revision: 'a'.repeat(40), installationId: 'org-forge:111111111111:o-example',
  instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890abcdef', identityStoreId: 'd-1234567890', homeRegion: 'us-west-2',
  excludedAccountIds: ['111111111111', '222222222222'],
  projects: [{ key: 'testapp', alias: 'testapp',
    environments: [{ key: 'beta', accountId: '555555555555' }, { key: 'prod-2', accountId: '666666666666' }] }] };

function fakeIdentityCenter() {
  const groups: { id: string; name: string; description: string }[] = [];
  const sets: { arn: string; name: string; owner: string; session: string; managed: string[]; inline?: string; provisioned: boolean }[] = [];
  const assignments: Array<{ groupId: string; arn: string; accountId: string }> = [];
  const writes: string[] = [];
  const find = (arn: string) => sets.find((set) => set.arn === arn)!;
  const waiting = new Map<string, typeof assignments[number]>();
  const state = { settle: true, pending: false };
  const api: runtime.ProjectAccessApi = {
    groups: async () => groups,
    sets: async () => sets,
    createGroup: async (name, description) => {
      const id = `group-${groups.length}`;
      writes.push('create-group'); groups.push({ name, description, id }); return id;
    },
    readGroup: async (id: string) => groups.find((group) => group.id === id)!,
    createSet: async (name, owner, session) => {
      const arn = `set-${sets.length}`; writes.push('create-set'); sets.push({ arn, name, owner, session, managed: [], provisioned: false });
      return arn;
    },
    readSet: async (arn) => ({ ...find(arn), customer: [], boundary: undefined }),
    isProvisioned: async (arn) => find(arn).provisioned,
    hasPendingCreate: async () => state.pending,
    putInline: async (arn, json) => { writes.push('put-inline'); find(arn).inline = json; },
    attachManaged: async (arn, policy) => { writes.push('attach-managed'); find(arn).managed.push(policy); },
    listAssignments: async (arn, accountId) => assignments.filter((a) => a.arn === arn && a.accountId === accountId)
      .map((a) => ({ PrincipalType: 'GROUP', PrincipalId: a.groupId, AccountId: accountId, PermissionSetArn: arn })),
    createAssignment: async (arn, accountId, groupId) => {
      const id = `request-${waiting.size}`;
      writes.push('create-assignment'); waiting.set(id, { arn, accountId, groupId }); return id;
    },
    waitForAssignment: async (id) => {
      if (!state.settle) throw new Error('assignment timed out');
      const tuple = waiting.get(id)!; assignments.push(tuple); find(tuple.arn).provisioned = true;
      return { PrincipalType: 'GROUP', PrincipalId: tuple.groupId, TargetId: tuple.accountId, PermissionSetArn: tuple.arn, TargetType: 'AWS_ACCOUNT' };
    },
    isLatest: async (arn, accountId) => assignments.some((a) => a.arn === arn && a.accountId === accountId),
  };
  return { api, groups, sets, writes, state, assignments };
}

describe('create-only reconciliation', () => {
  test('retired project markers reserve their alias even when grant names would not collide', async () => {
    const db = fakeIdentityCenter();
    db.groups.push({ name: 'testapp-ProdAdmins', id: 'old', description: 'org-forge:111111111111:o-example/project/retired/testapp/testapp-ProdAdmins' });
    await expect(runtime.reconcileProjectAccess({ ...plan, projects: [{ ...plan.projects[0], environments: [plan.projects[0].environments[0]] }] }, db.api)).rejects.toThrow(/alias/i);
    expect(db.writes).toEqual([]);
  });

  test('successful creates read back exact IDs and do not rescan the instance', async () => {
    const db = fakeIdentityCenter();
    db.api.groups = vi.fn(db.api.groups); db.api.sets = vi.fn(db.api.sets);
    await runtime.reconcileProjectAccess(plan, db.api);
    expect(db.api.groups).toHaveBeenCalledTimes(1);
    expect(db.api.sets).toHaveBeenCalledTimes(1);
  });
  test('unchanged stateless rerun and config removal perform no writes', async () => {
    const db = fakeIdentityCenter();
    expect(await runtime.reconcileProjectAccess(plan, db.api)).toEqual({ revision: plan.revision, checkedProjects: 1, createdGroups: 4, createdSets: 4, createdAssignments: 4 });
    db.writes.length = 0;
    const result = await runtime.reconcileProjectAccess(plan, db.api);
    expect(result).toMatchObject({ createdGroups: 0, createdSets: 0, createdAssignments: 0 });
    await runtime.reconcileProjectAccess({ ...plan, projects: [] }, db.api);
    expect(db.writes).toEqual([]);
    expect(db.assignments).toHaveLength(4);
  });

  test('refuses group collision and policy drift', async () => {
    const db = fakeIdentityCenter();
    db.groups.push({ id: 'manual', name: 'testapp-Dev', description: 'manually created' });
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow(/ownership/i);
    expect(db.writes).toEqual([]);
    db.groups.length = 0;
    await runtime.reconcileProjectAccess(plan, db.api);
    db.sets.find((s) => s.name === 'OrgForgeProdAdmin')!.inline = '{}';
    db.writes.length = 0;
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow(/drift/i);
    expect(db.writes).toEqual([]);
  });

  test('only resumes initial policy attachment when no provisioning or pending create exists', async () => {
    const db = fakeIdentityCenter();
    const put = db.api.putInline;
    db.api.putInline = async () => { throw new Error('interrupted'); };
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow('interrupted');
    db.api.putInline = put;
    db.state.pending = true;
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow(/provision|pending/i);
    expect(db.sets[0].inline).toBeUndefined();
    db.state.pending = false;
    await runtime.reconcileProjectAccess(plan, db.api);
    expect(db.assignments).toHaveLength(4);
  });

  test('indeterminate asynchronous creates fail without claiming success', async () => {
    const db = fakeIdentityCenter(); db.state.settle = false;
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow('assignment timed out');
    expect(db.assignments).toEqual([]);
    expect(db.writes.filter((write) => write === 'create-assignment')).toHaveLength(1);
  });

  test('async response must describe the exact group assignment', async () => {
    const db = fakeIdentityCenter(); const wait = db.api.waitForAssignment;
    db.api.waitForAssignment = async (id) => ({ ...await wait(id), PrincipalType: 'USER' });
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow(/tuple/i);
  });

  test('existing assignment is not enough when the account provisioning is stale', async () => {
    const db = fakeIdentityCenter(); await runtime.reconcileProjectAccess(plan, db.api);
    db.writes.length = 0;
    db.api.isLatest = async () => false;
    await expect(runtime.reconcileProjectAccess(plan, db.api)).rejects.toThrow(/provision/i);
    expect(db.writes).toEqual([]);
  });
});

test('Identity Center pagination follows explicit empty pages and rejects a repeating token', async () => {
  const pages = await runtime.collectPages(async (token) => token ? { items: ['exact'] } : { items: [], next: 'next' });
  expect(pages).toEqual(['exact']);
  await expect(runtime.collectPages(async () => ({ items: [], next: 'same' }))).rejects.toThrow(/pagination/);
});

test.each([
  ['groups', 'ListGroups', 'Groups'],
  ['sets', 'ListPermissionSets', 'PermissionSets'],
  ['assignments', 'ListAccountAssignments', 'AccountAssignments'],
  ['provisioning', 'ListAccountsForProvisionedPermissionSet', 'AccountIds'],
  ['pending creates', 'ListAccountAssignmentCreationStatus', 'AccountAssignmentsCreationStatus'],
] as const)('a missing later %s list in the writer cannot establish absence', async (kind, operation, field) => {
  class Command {
    constructor(public input: Record<string, unknown>) {}
  }
  const commands: Record<string, unknown>[] = [];
  class Client {
    async send(command: Command) {
      expect(command).toBeInstanceOf(Command);
      commands.push(command.input);
      return command.input.NextToken ? {} : { [field]: [], NextToken: 'later' };
    }
  }
  const api = runtime.createAwsApi(plan, undefined, () => ({
    SSOAdminClient: Client, IdentitystoreClient: Client, [`${operation}Command`]: Command,
  }));
  const set = 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-1234567890abcdef';
  const read = { groups: () => api.groups(), sets: () => api.sets(), assignments: () => api.listAssignments(set, '555555555555'),
    provisioning: () => api.isProvisioned(set), 'pending creates': () => api.hasPendingCreate(set) }[kind];
  await expect(read()).rejects.toThrow(/incomplete Identity Center.*page/);
  expect(commands.map((request) => request.NextToken)).toEqual([undefined, 'later']);
  if (kind === 'assignments') expect(commands[1]).toMatchObject({ InstanceArn: plan.instanceArn, PermissionSetArn: set, AccountId: '555555555555' });
});

test('a falsy non-string pagination token cannot end a successful read', async () => {
  await expect(runtime.collectPages(async () => ({ items: [], next: false as unknown as string }))).rejects.toThrow(/pagination/);
});

const fixedCore = { version: 1, installationId: plan.installationId, homeRegion: 'us-west-2', managementAccountId: '111111111111', orgInfraAccountId: '222222222222' };
const executionPin = { ...fixedCore, instanceArn: plan.instanceArn, identityStoreId: plan.identityStoreId };
const savedPin = { Name: '/org-forge/project-access/v1/binding', Type: 'String', Version: 1, Value: JSON.stringify(executionPin) };

function boundLambda(parameter: typeof savedPin | undefined, core: unknown = fixedCore) {
  const loads: string[] = [];
  const get = vi.fn(async (input: { Name: string; WithDecryption: boolean }, region: string) => ({ Parameter: parameter }));
  const handler = runtime.createProjectAccessHandler((module) => {
    loads.push(module);
    if (module === '@aws-sdk/client-ssm') return {
      GetParameterCommand: class { constructor(public input: { Name: string; WithDecryption: boolean }) {} },
      SSMClient: class {
        constructor(private options: { region: string }) {}
        async send(command: { input: { Name: string; WithDecryption: boolean } }) { return get(command.input, this.options.region); }
      },
    };
    if (module === '@aws-sdk/client-sso-admin') return { SSOAdminClient: class {} };
    if (module === '@aws-sdk/client-identitystore') return { IdentitystoreClient: class {} };
    throw new Error(`unexpected SDK: ${module}`);
  }, () => JSON.stringify(core));
  return { handler, get, loads };
}

test('Lambda loads the exact protected parameter before opening Identity Center clients', async () => {
  const { handler, get, loads } = boundLambda(savedPin);
  await expect(handler({ ...plan, projects: [] })).resolves.toMatchObject({ revision: plan.revision, checkedProjects: 0 });
  expect(get).toHaveBeenCalledExactlyOnceWith({ Name: '/org-forge/project-access/v1/binding', WithDecryption: false }, 'us-west-2');
  expect(loads).toEqual(['@aws-sdk/client-ssm', '@aws-sdk/client-sso-admin', '@aws-sdk/client-identitystore']);
});

test('Lambda refuses a legacy source-bearing pin without opening Identity Center clients', async () => {
  const { handler, loads } = boundLambda({ ...savedPin, Value: JSON.stringify({ ...executionPin, sourceAccountId: '333333333333' }) });
  await expect(handler({ ...plan, projects: [] })).rejects.toThrow(/execution binding/i);
  expect(loads).toEqual(['@aws-sdk/client-ssm']);
});

test.each([
  { ...plan, sourceAccountId: '333333333333' },
  { ...plan, projects: [{ ...plan.projects[0], repository: null }] },
])('the Lambda rejects a source-bearing plan before accessing services', async (stalePlan) => {
  const { handler, loads } = boundLambda(savedPin);
  await expect(handler(stalePlan)).rejects.toThrow(/invalid project access plan/);
  expect(loads).toEqual([]);
});

test.each([true, false])('shared permission sets require the full owner marker (full=%s)', async (full) => {
  const db = fakeIdentityCenter();
  await runtime.reconcileProjectAccess(plan, db.api);
  const debug = db.sets.find(({ name }) => name === 'OrgForgeNonProdDebug')!;
  expect(debug.owner).toBe(`${plan.installationId}/shared/OrgForgeNonProdDebug`);
  if (!full) debug.owner = `${plan.installationId}/shared`;
  db.writes.length = 0;
  const retry = runtime.reconcileProjectAccess(plan, db.api);
  if (full) await expect(retry).resolves.toMatchObject({ createdSets: 0 });
  else await expect(retry).rejects.toThrow(/ownership/i);
  expect(db.writes).toEqual([]);
});

test.each([
  undefined,
  { ...savedPin, Name: '/other/parameter' },
  { ...savedPin, Type: 'SecureString' },
  { ...savedPin, Version: 2 },
  { ...savedPin, Value: '{' },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, identityStoreId: undefined }) },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, instanceArn: 'arn:aws:sso:::instance/ssoins-0000000000000000' }) },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, sourceAccountId: '999999999999' }) },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, managementAccountId: '999999999999' }) },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, orgInfraAccountId: '999999999999' }) },
  { ...savedPin, Value: JSON.stringify({ ...executionPin, unexpected: true }) },
])('a missing, malformed or mismatched parameter never opens Identity Center clients: %j', async (parameter) => {
  const { handler, get, loads } = boundLambda(parameter);
  await expect(handler({ ...plan, projects: [] })).rejects.toThrow(/execution binding/i);
  expect(get).toHaveBeenCalledOnce();
  expect(loads).toEqual(['@aws-sdk/client-ssm']);
});

test('Lambda refuses a plan outside the version core before reading any parameter', async () => {
  const { handler, loads } = boundLambda(savedPin);
  await expect(handler({ ...plan, homeRegion: 'us-east-1', projects: [] })).rejects.toThrow(/execution binding/i);
  await expect(handler({ ...plan, excludedAccountIds: ['111111111111'], projects: [] })).rejects.toThrow(/execution binding/i);
  expect(loads).toEqual([]);
});

test('Lambda cannot use inline Identity Center coordinates instead of reading the protected parameter', async () => {
  const { handler, loads } = boundLambda(savedPin, executionPin);
  await expect(handler({ ...plan, projects: [] })).rejects.toThrow(/execution binding/i);
  expect(loads).toEqual([]);
});

test('reusable debug definitions compare resource ownership using a condition, not an invalid IAM ARN variable', async () => {
  const db = fakeIdentityCenter(); await runtime.reconcileProjectAccess(plan, db.api);
  for (const name of ['OrgForgeNonProdDebug', 'OrgForgeProdDebug']) {
    const policy = JSON.parse(db.sets.find((set) => set.name === name)!.inline!);
    expect(policy.Statement).toEqual([
      { Effect: 'Allow', Action: ['codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution', 'codepipeline:ListPipelineExecutions', 'codepipeline:ListActionExecutions'],
        Resource: 'arn:aws:codepipeline:*:*:orgforge-local-*', Condition: { StringEquals: { 'aws:ResourceAccount': '${aws:PrincipalAccount}' } } },
      { Effect: 'Allow', Action: ['logs:GetLogEvents'], Resource: 'arn:aws:logs:*:*:log-group:/orgforge/project-debug/*:log-stream:*',
        Condition: { StringEquals: { 'aws:ResourceAccount': '${aws:PrincipalAccount}' } } },
    ]);
  }
});
