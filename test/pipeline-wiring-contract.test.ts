import { App, TreeInspector, type CfnResource, type IInspectable } from 'aws-cdk-lib';
import { CfnProject } from 'aws-cdk-lib/aws-codebuild';
import { CfnPipeline } from 'aws-cdk-lib/aws-codepipeline';
import { CfnManagedPolicy, CfnPolicy, CfnRole } from 'aws-cdk-lib/aws-iam';
import { CodeBuildStep, CodePipeline, ManualApprovalStep } from 'aws-cdk-lib/pipelines';
import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { assertPipelineWiring } from '../lib/pipeline/readiness-adapter.js';
import { pipelineBinding } from './fixtures/pipeline.js';

// Only the publisher's asset bundling is stubbed; build the actual pipeline construct without synthesis.
const writer = vi.hoisted(() => ({
  version: 1,
  arn: (version: number) => `arn:aws:lambda:us-west-2:222222222222:function:OrgForgeProjectAccessWriter:${version}`,
}));
vi.mock('../lib/infrastructure/project-access-function.js', async (original) => ({
  ...await original<typeof import('../lib/infrastructure/project-access-function.js')>(),
  createProjectAccessWriter: () => ({ functionArn: writer.arn(writer.version) }),
}));

test.each([
  [false, false, 'pnpm exec tsx bin/reconcile-foundation.ts'],
  [false, true, 'pnpm exec tsx bin/reconcile-foundation.ts'],
  [true, false, 'pnpm exec tsx bin/reconcile-project-access.ts'],
  [true, true, 'pnpm exec tsx bin/reconcile-project-access.ts'],
] as const)('only approved Reconcile receives the access revision (publisher=%s, imports=%s)', (publishProjectAccess, hasImports, command) => {
  const addWave = vi.spyOn(CodePipeline.prototype, 'addWave');
  try {
    const stack = new OrganizationPipelineStack(new App({ autoSynth: false }), 'Pipeline', { binding: pipelineBinding,
      organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org'), publishProjectAccess,
      importedAccounts: hasImports ? [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }] : undefined });
    const pipelines = stack.node.findAll().filter((node): node is CfnPipeline => node instanceof CfnPipeline);
    expect(pipelines).toHaveLength(1);
    const [pipeline] = pipelines;
    expect(stack.resolve(pipeline.logicalId)).toBe('OrganizationPipelineC0DB5B4A');
    expect(pipeline).toMatchObject({ name: 'OrgForgeOrganizationPipeline', pipelineType: 'V2', executionMode: 'QUEUED' });

    const stages = stack.resolve(pipeline.stages) as CfnPipeline.StageDeclarationProperty[];
    expect(stages.map(({ name }) => name)).toEqual(['Source', 'Build', 'UpdatePipeline', 'Foundation']);
    const actions = (name: string): CfnPipeline.ActionDeclarationProperty[] => stack.resolve(stages.find((stage) => stage.name === name)?.actions);
    const [sourceAction] = actions('Source');
    expect(sourceAction).toMatchObject({
      name: 'organization', actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
      configuration: { RepositoryName: 'organization', BranchName: 'main' },
    });
    const [approve, reconcileAction, importAction] = actions('Foundation');
    expect(approve).toMatchObject({ name: 'ApproveFoundation', actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' } });
    expect(reconcileAction.name).toBe('Reconcile');
    expect(approve.runOrder).toBeLessThan(reconcileAction.runOrder!);
    if (hasImports) {
      expect(importAction.name).toBe('ImportAccounts');
      expect(reconcileAction.runOrder).toBeLessThan(importAction.runOrder!);
    } else expect(importAction).toBeUndefined();

    const delivery = stack.node.findChild('Delivery') as CodePipeline;
    const mutationProject = delivery.selfMutationProject.node.defaultChild as CfnProject;
    const mutationRole = delivery.selfMutationProject.role?.node.defaultChild as CfnRole;
    expect(mutationRole.roleName).toBe('OrgForgePipelineSelfMutationRole');
    expect(stack.resolve(mutationProject.serviceRole)).toEqual({ 'Fn::GetAtt': [stack.resolve(mutationRole.logicalId), 'Arn'] });
    const [synthAction] = actions('Build');
    expect(synthAction.name).toBe('Synth');
    expect(synthAction.outputArtifacts).toHaveLength(1);
    expect(actions('UpdatePipeline')).toEqual([expect.objectContaining({
      name: 'SelfMutate', runOrder: 1,
      actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
      inputArtifacts: synthAction.outputArtifacts,
      configuration: expect.objectContaining({ ProjectName: { Ref: stack.resolve(mutationProject.logicalId) } }),
    })]);

    const synth = delivery.synth as CodeBuildStep;
    const wave = addWave.mock.results[0].value;
    expect(wave.id).toBe('Foundation');
    expect(wave.pre.map((step: ManualApprovalStep) => step.id)).toEqual(['ApproveFoundation']);
    expect(wave.pre[0]).toBeInstanceOf(ManualApprovalStep);
    expect(wave.post.map((step: CodeBuildStep) => step.id)).toEqual(hasImports ? ['Reconcile', 'ImportAccounts'] : ['Reconcile']);
    const [reconcile, imports] = wave.post as CodeBuildStep[];
    expect(reconcile.dependencies).toContain(wave.pre[0]);
    expect(reconcile.inputs[0].fileSet).toBe(synth.inputs[0].fileSet);
    const revision = stack.resolve(reconcile.env.ORG_FORGE_ACCESS_REVISION);
    expect(revision).toEqual(expect.stringMatching(/^#\{[^.]+\.CommitId\}$/));
    if (hasImports) {
      expect(imports.dependencies).toContain(reconcile);
      expect(revision).toBe(stack.resolve(imports.env.ORG_FORGE_IMPORT_REVISION));
    }
    expect(reconcile.commands).toEqual([command]);
    expect(synth.commands.join(' ')).toContain('--no-lookups');
    expect(synth.env).not.toHaveProperty('ORG_FORGE_ACCESS_REVISION');
    expect(synth.commands.join(' ')).not.toMatch(/phase2|reconcile-(?:foundation|project-access)|cloudtrail/i);
  } finally { addWave.mockRestore(); }
});

test('changing the qualified writer version only updates the Reconcile project and its invoke grant', () => {
  const capture = (version: number) => {
    writer.version = version;
    const stack = new OrganizationPipelineStack(new App({ autoSynth: false }), 'Pipeline', { binding: pipelineBinding,
      organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org'), publishProjectAccess: true,
      importedAccounts: [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }] });
    const nodes = stack.node.findAll();
    function properties<Props>(resources: (CfnResource & IInspectable)[]): Record<string, Props> {
      return Object.fromEntries(resources.map((resource) => {
        const inspector = new TreeInspector();
        resource.inspect(inspector);
        return [stack.resolve(resource.logicalId), stack.resolve(inspector.attributes['aws:cdk:cloudformation:props'])];
      }));
    }
    return {
      pipelines: properties<{ stages: { name: string; actions: { name: string; configuration: { ProjectName: { Ref: string } } }[] }[] }>(
        nodes.filter((node) => node instanceof CfnPipeline)),
      projects: properties<{ serviceRole: unknown; environment: { environmentVariables: { name: string; type: string; value: string }[] } }>(
        nodes.filter((node) => node instanceof CfnProject)),
      roles: properties<{ roleName: string }>(nodes.filter((node) => node instanceof CfnRole)),
      policies: properties<{ policyName: string; roles: { Ref: string }[]; policyDocument: { Statement: { Action: string; Resource: unknown }[] } }>(
        nodes.filter((node) => node instanceof CfnPolicy)),
      managedPolicies: properties(nodes.filter((node) => node instanceof CfnManagedPolicy)),
    };
  };

  const originalVersion = writer.version;
  try {
    const expected = capture(1);
    const [pipeline] = Object.values(expected.pipelines);
    const reconcile = pipeline.stages.find((stage) => stage.name === 'Foundation')!.actions.find((action) => action.name === 'Reconcile')!;
    const projectId = reconcile.configuration.ProjectName.Ref;
    const project = expected.projects[projectId];
    const versions = project.environment.environmentVariables.filter(({ name }) => name === 'ORG_FORGE_PROJECT_ACCESS_VERSION');
    expect(versions).toEqual([{ name: 'ORG_FORGE_PROJECT_ACCESS_VERSION', type: 'PLAINTEXT', value: writer.arn(1) }]);

    const policy = Object.values(expected.policies).find(({ policyName }) => policyName === 'OrgForgeProjectAccessReconcile')!;
    expect(policy.roles).toEqual([{ Ref: expect.any(String) }]);
    const roleId = policy.roles[0].Ref;
    expect(expected.roles[roleId].roleName).toBe('OrgForgeDeployBuildRole');
    expect(project.serviceRole).toEqual({ 'Fn::GetAtt': [roleId, 'Arn'] });
    const invokes = policy.policyDocument.Statement.filter(({ Action }) => Action === 'lambda:InvokeFunction');
    expect(invokes).toEqual([{
      Action: 'lambda:InvokeFunction', Effect: 'Allow', Resource: writer.arn(1),
      Condition: { ArnEquals: { 'codebuild:ProjectArn': { 'Fn::GetAtt': [projectId, 'Arn'] } } },
    }]);

    // Change just the two expected references; compare all inspected properties without filtering any role or policy.
    versions[0].value = writer.arn(2);
    invokes[0].Resource = writer.arn(2);
    expect(capture(2)).toEqual(expected);
  } finally { writer.version = originalVersion; }
});

test('bootstrap and pipeline self-mutation entrypoints do not invoke approved foundation reconciliation', () => {
  for (const entry of ['bootstrap.ts', 'organization-pipeline.ts']) {
    const code = readFileSync(new URL(`../bin/${entry}`, import.meta.url), 'utf8');
    expect(code).not.toMatch(/runPhase2Command|approved-reconcile|reconcile-foundation|reconcile-project-access|cloudtrail\/(?:aws-adapter|reconcile)/i);
  }
});

const region = 'us-west-2';
function fixture(): { native: any; live: any } {
  // Independent native/live literals: do not derive expected values through the projector.
  return { native: {
    Name: 'Organization', RoleArn: 'arn:pipeline-role', PipelineType: 'V2', ExecutionMode: 'QUEUED',
    ArtifactStore: { Type: 'S3', Location: 'owned-bucket', EncryptionKey: { Id: 'arn:owned-key', Type: 'KMS' } },
    Stages: [
      { Name: 'Source', Actions: [{ Name: 'Source', ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' },
        Configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: false },
        RoleArn: 'arn:source-role', OutputArtifacts: [{ Name: 'SourceOutput' }] }] },
      { Name: 'Build', Actions: [{ Name: 'Synth', ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' },
        Configuration: { ProjectName: 'OwnedBuild', EnvironmentVariables: '[{"name":"ACCOUNT","value":"222222222222"}]' },
        InputArtifacts: [{ Name: 'SourceOutput' }], OutputArtifacts: [{ Name: 'Assembly' }] }] },
      { Name: 'Foundation', Actions: [{ Name: 'Approve', ActionTypeId: { Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' } }] },
    ],
  }, live: {
    name: 'Organization', roleArn: 'arn:pipeline-role', pipelineType: 'V2', executionMode: 'QUEUED',
    artifactStore: { type: 'S3', location: 'owned-bucket', encryptionKey: { id: 'arn:owned-key', type: 'KMS' } },
    stages: [
      { name: 'Source', actions: [{ name: 'Source', actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
        configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: 'false' },
        roleArn: 'arn:source-role', region, runOrder: 1, inputArtifacts: [], outputArtifacts: [{ name: 'SourceOutput' }] }] },
      { name: 'Build', actions: [{ name: 'Synth', actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
        configuration: { ProjectName: 'OwnedBuild', EnvironmentVariables: '[{"name":"ACCOUNT","value":"222222222222"}]' },
        region, runOrder: 1, inputArtifacts: [{ name: 'SourceOutput' }], outputArtifacts: [{ name: 'Assembly' }] }] },
      { name: 'Foundation', actions: [{ name: 'Approve', actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' },
        configuration: {}, region, runOrder: 1, inputArtifacts: [], outputArtifacts: [] }] },
    ],
  } };
}
function parent(value: any, path: string) {
  const keys = path.split('.'); const key = keys.pop()!;
  return { value: keys.reduce((v, k) => v[k], value), key };
}
function set(value: any, path: string, replacement: unknown) { const p = parent(value, path); p.value[p.key] = replacement; }
function remove(value: any, path: string) { const p = parent(value, path); delete p.value[p.key]; }
const check = (f: ReturnType<typeof fixture>) => assertPipelineWiring(f.live, f.native, region);

test('the independently specified healthy contract passes without mutating either input', () => {
  const f = fixture(); const before = structuredClone(f);
  check(f); expect(f).toEqual(before);
});

test('readiness accepts the matching CodeCommit namespace used to bind the build to CommitId', () => {
  const f = fixture();
  f.live.stages[0].actions[0].namespace = 'SourceVariables';
  f.native.Stages[0].Actions[0].Namespace = 'SourceVariables';
  const overrides = '[{"name":"ORG_FORGE_ACCESS_REVISION","type":"PLAINTEXT","value":"#{SourceVariables.CommitId}"}]';
  f.live.stages[1].actions[0].configuration.EnvironmentVariables = overrides;
  f.native.Stages[1].Actions[0].Configuration.EnvironmentVariables = overrides;
  check(f);
  f.live.stages[0].actions[0].namespace = 'OtherSource';
  expect(() => check(f)).toThrow(/wiring differs.*namespace/);
  delete f.live.stages[0].actions[0].namespace;
  expect(() => check(f)).toThrow(/wiring differs.*namespace/);
});

test.each([null, '', 42])('readiness rejects a malformed CodeCommit namespace even when both sides agree (%s)', (namespace) => {
  const f = fixture();
  f.live.stages[0].actions[0].namespace = namespace;
  f.native.Stages[0].Actions[0].Namespace = namespace;
  expect(() => check(f)).toThrow(/requires valid protected fields.*namespace/);
});

test.each([
  '', 'artifactStore', 'artifactStore.encryptionKey', 'stages.0', 'stages.0.actions.0',
  'stages.0.actions.0.actionTypeId', 'stages.0.actions.0.outputArtifacts.0',
  'stages.1.actions.0.inputArtifacts.0', 'stages.1.actions.0.outputArtifacts.0',
])('unknown structural attributes added/changed/removed at %s never affect the verdict', (path) => {
  const f = fixture();
  const object = path ? path.split('.').reduce((v, k) => v[k], f.live) : f.live;
  for (const value of ['metadata', 42, null, { additional: ['fields'] }]) {
    object.__type = value; object.futureAttribute = value; check(f);
  }
  delete object.__type; delete object.futureAttribute; check(f);
});

const protectedFields = [
  ['name', 'Name'], ['roleArn', 'RoleArn'], ['pipelineType', 'PipelineType'], ['executionMode', 'ExecutionMode'],
  ['artifactStore.type', 'ArtifactStore.Type'], ['artifactStore.location', 'ArtifactStore.Location'],
  ['artifactStore.encryptionKey.id', 'ArtifactStore.EncryptionKey.Id'], ['artifactStore.encryptionKey.type', 'ArtifactStore.EncryptionKey.Type'],
  ['stages.0.name', 'Stages.0.Name'], ['stages.0.actions.0.name', 'Stages.0.Actions.0.Name'],
  ['stages.0.actions.0.actionTypeId.category', 'Stages.0.Actions.0.ActionTypeId.Category'],
  ['stages.0.actions.0.actionTypeId.owner', 'Stages.0.Actions.0.ActionTypeId.Owner'],
  ['stages.0.actions.0.actionTypeId.provider', 'Stages.0.Actions.0.ActionTypeId.Provider'],
  ['stages.0.actions.0.actionTypeId.version', 'Stages.0.Actions.0.ActionTypeId.Version'],
  ['stages.0.actions.0.configuration.RepositoryName', 'Stages.0.Actions.0.Configuration.RepositoryName'],
  ['stages.0.actions.0.configuration.BranchName', 'Stages.0.Actions.0.Configuration.BranchName'],
  ['stages.0.actions.0.configuration.PollForSourceChanges', 'Stages.0.Actions.0.Configuration.PollForSourceChanges'],
  ['stages.0.actions.0.roleArn', 'Stages.0.Actions.0.RoleArn'],
  ['stages.0.actions.0.outputArtifacts.0.name', 'Stages.0.Actions.0.OutputArtifacts.0.Name'],
  ['stages.1.actions.0.configuration.ProjectName', 'Stages.1.Actions.0.Configuration.ProjectName'],
  ['stages.1.actions.0.configuration.EnvironmentVariables', 'Stages.1.Actions.0.Configuration.EnvironmentVariables'],
  ['stages.1.actions.0.inputArtifacts.0.name', 'Stages.1.Actions.0.InputArtifacts.0.Name'],
  ['stages.1.actions.0.outputArtifacts.0.name', 'Stages.1.Actions.0.OutputArtifacts.0.Name'],
];
test.each(protectedFields)('changing protected %s fails', (livePath) => {
  const f = fixture(); set(f.live, livePath, 'CHANGED_SECRET');
  expect(() => check(f)).toThrow(/wiring differs/);
  try { check(f); } catch (error) { expect(String(error)).not.toContain('CHANGED_SECRET'); }
});
test.each(protectedFields)('removing protected %s fails', (livePath) => {
  const f = fixture(); remove(f.live, livePath); expect(() => check(f)).toThrow(/wiring differs/);
});

test.each([
  ['stages.0.actions.0.region', 'eu-west-1'], ['stages.0.actions.0.runOrder', 2],
])('changing defaulted %s still fails', (path, value) => {
  const f = fixture(); set(f.live, path, value); expect(() => check(f)).toThrow(/wiring differs/);
});

test.each(['stages', 'stages.0.actions', 'stages.0.actions.0.outputArtifacts', 'stages.1.actions.0.inputArtifacts'])('extra or missing members in %s fail', (path) => {
  const f = fixture(); const list = path.split('.').reduce((v, k) => v[k], f.live);
  list.push(structuredClone(list[0])); expect(() => check(f)).toThrow(/wiring differs/);
  list.length = 0; expect(() => check(f)).toThrow(/wiring differs/);
});
test('stage/action/artifact order is preserved', () => {
  for (const path of ['stages', 'stages.0.actions', 'stages.0.actions.0.outputArtifacts']) {
    const f = fixture();
    if (path !== 'stages') {
      const nativePath = path === 'stages.0.actions' ? 'Stages.0.Actions' : 'Stages.0.Actions.0.OutputArtifacts';
      const n = nativePath.split('.').reduce((v, k) => v[k], f.native);
      const a = path.split('.').reduce((v, k) => v[k], f.live);
      const extraNative = structuredClone(n[0]); const extraLive = structuredClone(a[0]);
      extraNative.Name = 'Other'; extraLive.name = 'Other'; n.push(extraNative); a.push(extraLive);
    }
    check(f); path.split('.').reduce((v, k) => v[k], f.live).reverse();
    expect(() => check(f)).toThrow(/wiring differs/);
  }
});

test.each(['ExtraSetting', '__type', 'constructor'])('configuration key %s is strict data, not metadata', (key) => {
  const f = fixture(); f.live.stages[1].actions[0].configuration[key] = 'SECRET_VALUE';
  expect(() => check(f)).toThrow(/wiring differs/);
  f.native.Stages[1].Actions[0].Configuration[key] = 'SECRET_VALUE'; check(f);
  remove(f.live.stages[1].actions[0].configuration, key); expect(() => check(f)).toThrow(/wiring differs/);
});

test('only documented structural defaults are equivalent to omission', () => {
  const f = fixture(); delete f.native.PipelineType; delete f.native.ExecutionMode;
  f.live.pipelineType = 'V1'; f.live.executionMode = 'SUPERSEDED'; check(f);
  for (const stage of f.live.stages) for (const action of stage.actions) {
    delete action.region; delete action.runOrder;
    if (!action.inputArtifacts.length) delete action.inputArtifacts;
    if (!action.outputArtifacts.length) delete action.outputArtifacts;
  }
  delete f.live.stages[2].actions[0].configuration; check(f);
});

test('explicit encryption cannot appear or disappear unnoticed', () => {
  const f = fixture(); delete f.native.ArtifactStore.EncryptionKey;
  expect(() => check(f)).toThrow(/wiring differs/);
  delete f.live.artifactStore.encryptionKey; check(f);
  f.native.ArtifactStore.EncryptionKey = { Id: 'arn:owned-key', Type: 'KMS' };
  expect(() => check(f)).toThrow(/wiring differs/);
});

test.each(protectedFields.filter(([p]) => !['pipelineType', 'executionMode', 'stages.0.actions.0.roleArn',
  'stages.0.actions.0.configuration.PollForSourceChanges', 'stages.1.actions.0.configuration.EnvironmentVariables'].includes(p)))('equally missing required %s never passes', (livePath, nativePath) => {
  const f = fixture(); remove(f.live, livePath); remove(f.native, nativePath);
  expect(() => check(f)).toThrow(/contract v2/);
});

test.each([
  ['name', 'Name', ''], ['stages', 'Stages', []], ['stages.0.actions', 'Stages.0.Actions', []],
  ['stages.0.actions.0.configuration', 'Stages.0.Actions.0.Configuration', null],
  ['artifactStore', 'ArtifactStore', null], ['stages.0.actions.0.actionTypeId', 'Stages.0.Actions.0.ActionTypeId', null],
  ['stages.0.actions.0.inputArtifacts', 'Stages.0.Actions.0.InputArtifacts', null],
  ['stages.0.actions.0.runOrder', 'Stages.0.Actions.0.RunOrder', 0],
])('equally malformed %s fails without raw values', (livePath, nativePath, value) => {
  const f = fixture(); set(f.live, livePath as string, value); set(f.native, nativePath as string, value);
  expect(() => check(f)).toThrow();
});

test.each([
  ['artifactStores', 'ArtifactStores', { 'eu-west-1': { type: 'S3', location: 'other' } }],
  ['triggers', 'Triggers', [{ providerType: 'CodeStarSourceConnection' }]],
  ['variables', 'Variables', [{ name: 'Override', defaultValue: 'SECRET_VALUE' }]],
  ['stages.0.beforeEntry', 'Stages.0.BeforeEntry', { conditions: [] }],
  ['stages.0.onSuccess', 'Stages.0.OnSuccess', { conditions: [] }],
  ['stages.0.onFailure', 'Stages.0.OnFailure', { result: 'ROLLBACK' }],
  ['stages.0.actions.0.commands', 'Stages.0.Actions.0.Commands', ['SECRET_VALUE']],
  ['stages.0.actions.0.outputVariables', 'Stages.0.Actions.0.OutputVariables', ['Override']],
  ['stages.0.actions.0.environmentVariables', 'Stages.0.Actions.0.EnvironmentVariables', [{ name: 'Override', value: 'SECRET_VALUE' }]],
  ['stages.1.actions.0.namespace', 'Stages.1.Actions.0.Namespace', 'Override'],
  ['stages.2.actions.0.timeoutInMinutes', 'Stages.2.Actions.0.TimeoutInMinutes', 1],
])('known unsupported behavior at %s is not ignored on either side', (livePath, nativePath, value) => {
  for (const side of ['live', 'native'] as const) {
    const f = fixture(); set(f[side], (side === 'live' ? livePath : nativePath) as string, value);
    expect(() => check(f)).toThrow(/contract v2.*unsupported/);
    try { check(f); } catch (error) { expect(String(error)).not.toContain('SECRET_VALUE'); }
  }
});

test('empty unsupported collections are inactive, not new execution behavior', () => {
  const f = fixture(); f.live.triggers = []; f.live.variables = []; f.live.artifactStores = {};
  f.live.stages[0].actions[0].commands = []; f.live.stages[0].actions[0].outputVariables = [];
  f.live.stages[0].actions[0].environmentVariables = []; check(f);
});

test.each([undefined, null, [], 'SECRET_VALUE'])('missing/malformed pipeline input is a safe contract error', (value) => {
  const f = fixture(); f.live = value;
  expect(() => check(f)).toThrow(/contract v2/);
  try { check(f); } catch (error) { expect(String(error)).not.toContain('SECRET_VALUE'); }
});

test('unsupported features identify the exact stage and action without dumping values', () => {
  const f = fixture(); f.live.stages[2].actions[0].timeoutInMinutes = 10;
  expect(() => check(f)).toThrow('pipeline.stages[2].actions[0].timeoutInMinutes');
});

test('object member ordering never affects the verdict', () => {
  const reverseKeys = (value: any): any => Array.isArray(value) ? value.map(reverseKeys) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverseKeys(v)])) : value;
  const f = fixture(); f.live = reverseKeys(f.live); check(f);
});

test('native structural attributes are ignored at every supported nesting level too', () => {
  const f = fixture();
  for (const path of ['', 'ArtifactStore', 'ArtifactStore.EncryptionKey', 'Stages.0', 'Stages.0.Actions.0',
    'Stages.0.Actions.0.ActionTypeId', 'Stages.0.Actions.0.OutputArtifacts.0', 'Stages.1.Actions.0.InputArtifacts.0']) {
    const value = path ? path.split('.').reduce((v, k) => v[k], f.native) : f.native;
    value.NewMetadata = { arbitrary: ['ignored'] }; check(f); delete value.NewMetadata; check(f);
  }
});

test.each(['artifactStore', 'artifactStore.encryptionKey', 'stages.0.actions.0.actionTypeId'])('an absent %s object follows required/optional contract rules', (path) => {
  const f = fixture();
  const nativePath = { artifactStore: 'ArtifactStore', 'artifactStore.encryptionKey': 'ArtifactStore.EncryptionKey',
    'stages.0.actions.0.actionTypeId': 'Stages.0.Actions.0.ActionTypeId' }[path]!;
  remove(f.live, path); remove(f.native, nativePath);
  // An entirely omitted encryption key is the intentional AWS-managed mode.
  if (path === 'artifactStore.encryptionKey') check(f);
  else expect(() => check(f)).toThrow(/contract v2/);
});

test('native true normalizes to service string true, without masking a false value', () => {
  const f = fixture(); f.native.Stages[0].Actions[0].Configuration.PollForSourceChanges = true;
  f.live.stages[0].actions[0].configuration.PollForSourceChanges = 'true'; check(f);
  f.live.stages[0].actions[0].configuration.PollForSourceChanges = 'false'; expect(() => check(f)).toThrow(/wiring differs/);
});

test.each([
  { expected: { DECLARED_SECRET: 'value' }, actual: { LIVE_SECRET: 'value' } },
  { expected: [{ DECLARED_SECRET: 'value' }], actual: [{ LIVE_SECRET: 'value' }] },
])('malformed configuration values are opaque in difference diagnostics', ({ expected, actual }) => {
  const f = fixture();
  f.native.Stages[2].Actions[0].Configuration = { CustomData: expected };
  f.live.stages[2].actions[0].configuration = { CustomData: actual };
  expect(() => check(f)).toThrow(/configuration.CustomData/);
  try { check(f); } catch (error) {
    expect(String(error)).not.toMatch(/DECLARED_SECRET|LIVE_SECRET/);
  }
});

test('malformed configuration collections cannot expose nested contents either', () => {
  const f = fixture();
  f.native.Stages[2].Actions[0].Configuration = [{ DECLARED_SECRET: 'value' }];
  f.live.stages[2].actions[0].configuration = [{ LIVE_SECRET: 'value' }];
  expect(() => check(f)).toThrow(/configuration/);
  try { check(f); } catch (error) { expect(String(error)).not.toMatch(/DECLARED_SECRET|LIVE_SECRET/); }
});
