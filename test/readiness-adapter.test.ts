import { expect, test } from 'vitest';
import { assertPipelineWiring, createReadinessAdapter } from '../lib/pipeline/readiness-adapter.js';
import { CodePipelineClient, GetPipelineCommand } from '@aws-sdk/client-codepipeline';
import type { DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';

const installationId = 'org-forge:111111111111:o-example';
const t: DeploymentTarget = { key: 'member/222222222222/us-west-2/OrganizationPipelineStack', kind: 'member', accountId: '222222222222', region: 'us-west-2', stackName: 'OrganizationPipelineStack', purpose: 'pipeline', action: 'deploy', updateOwner: 'cdk-self-mutation' };
const key = 'arn:aws:kms:us-west-2:222222222222:key/12345678-1234-1234-1234-123456789012';
const role = 'arn:aws:iam::222222222222:role/PipelineRole';
const buildRole = 'arn:aws:iam::222222222222:role/BuildRole';
const pipelineArn = 'arn:aws:codepipeline:us-west-2:222222222222:OrgPipeline';
const stages = [{ Name: 'Source', Actions: [{ Name: 'Source', ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' }, Configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: 'false' }, RoleArn: 'arn:aws:iam::333333333333:role/OrgForgeGitReadRole', OutputArtifacts: [{ Name: 'SourceOutput' }], RunOrder: 1 }] },
  { Name: 'Deploy', Actions: [{ Name: 'Deploy', ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' }, Configuration: { ProjectName: 'OrgBuild' }, InputArtifacts: [{ Name: 'SourceOutput' }], RunOrder: 1 }] }];
function fixture(damage = '', managed = false, options: {
  nativePolling?: boolean;
  actionTypeOverrides?: Record<string, string>;
  approval?: { native?: Record<string, string> | null; live?: Record<string, string> | null };
} = {}) {
  const calls: { account: string; region: string; name: string; input: any }[] = []; const assumed: string[] = [];
  const template: import('../lib/inventory/types.js').CfnTemplate = { Resources: {
    Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'OrgPipeline', RoleArn: role, PipelineType: 'V2', ExecutionMode: 'QUEUED', ArtifactStore: { Type: 'S3', Location: 'artifacts-fixture', EncryptionKey: { Id: key, Type: 'KMS' } }, Stages: structuredClone(stages) } },
    Build: { Type: 'AWS::CodeBuild::Project', Properties: { Name: 'OrgBuild', ServiceRole: buildRole, Source: { Type: 'CODEPIPELINE' }, Artifacts: { Type: 'CODEPIPELINE' } } },
    Key: { Type: 'AWS::KMS::Key', Properties: { EnableKeyRotation: true } }, Alias: { Type: 'AWS::KMS::Alias', Properties: { AliasName: 'alias/artifacts-fixture', TargetKeyId: key } },
    Rule: { Type: 'AWS::Events::Rule', Properties: { Name: 'ForwardedPush', EventBusName: 'org-forge-org-bus', State: 'ENABLED', EventPattern: { source: ['aws.codecommit'] }, Targets: [{ Id: 'Pipeline', Arn: pipelineArn, RoleArn: role }] } },
    Bus: { Type: 'AWS::Events::EventBus', Properties: { Name: 'org-forge-org-bus' } },
    BusPolicy: { Type: 'AWS::Events::EventBusPolicy', Properties: { EventBusName: 'org-forge-org-bus', StatementId: 'SourceAccount', Statement: { Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::333333333333:root' }, Action: 'events:PutEvents', Resource: 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge-org-bus' } } },
    Repository: { Type: 'AWS::CodeCommit::Repository', Properties: { RepositoryName: 'organization' } },
    Ecr: { Type: 'AWS::ECR::Repository', Properties: { RepositoryName: 'org-forge/payments-test', ImageTagMutability: 'IMMUTABLE', EncryptionConfiguration: { EncryptionType: 'AES256' } } },
  } };
  if (options.nativePolling !== undefined) {
    const source = (template.Resources.Pipeline.Properties!.Stages as any[])[0].Actions[0];
    source.Configuration.PollForSourceChanges = options.nativePolling;
  }
  if (options.approval) {
    (template.Resources.Pipeline.Properties!.Stages as any[]).push({ Name: 'Foundation', Actions: [{
      Name: 'ApproveFoundation', ActionTypeId: { Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' }, RunOrder: 1,
      ...(options.approval.native !== undefined ? { Configuration: options.approval.native } : {}),
    }] });
  }
  const physicalIds: Record<string, string> = { Pipeline: 'OrgPipeline', Build: 'OrgBuild', Key: key.split('/').pop()!, Alias: 'alias/artifacts-fixture', Rule: 'ForwardedPush', Bus: 'org-forge-org-bus', Repository: 'organization', Ecr: 'org-forge/payments-test' };
  if (managed) {
    delete (template.Resources.Pipeline.Properties!.ArtifactStore as any).EncryptionKey;
    delete template.Resources.Key; delete template.Resources.Alias;
    delete physicalIds.Key; delete physicalIds.Alias;
  }
  const liveStages: any[] = stages.map((s) => ({ name: s.Name, actions: s.Actions.map((a: any) => ({ name: a.Name,
    actionTypeId: { category: a.ActionTypeId.Category, owner: 'AWS', provider: a.ActionTypeId.Provider, version: '1' },
    configuration: damage === 'polling' && a.ActionTypeId.Provider === 'CodeCommit' ? { ...a.Configuration, PollForSourceChanges: 'true' } : a.Configuration,
    roleArn: damage === 'sourceRole' && a.RoleArn ? 'arn:aws:iam::999999999999:role/Foreign' : a.RoleArn, runOrder: 1,
    inputArtifacts: a.InputArtifacts?.map((v: any) => ({ name: damage === 'artifact' ? 'WrongOutput' : v.Name })), outputArtifacts: a.OutputArtifacts?.map((v: any) => ({ name: v.Name })),
  })) }));
  if (options.approval) liveStages.push({ name: 'Foundation', actions: [{
    name: 'ApproveFoundation', actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' }, runOrder: 1,
    inputArtifacts: [], outputArtifacts: [], ...(options.approval.live !== undefined ? { configuration: options.approval.live } : {}),
  }] });
  if (options.actionTypeOverrides) for (const stage of liveStages) for (const action of stage.actions) {
    Object.assign(action.actionTypeId, options.actionTypeOverrides);
  }
  const clients = (account: string, region: string) => {
    const client = { async send(command: any) {
      const name = command.constructor.name; const input = command.input; calls.push({ account, region, name, input });
      if (damage === 'denied' && name === 'GetPipelineCommand') throw new Error('AccessDenied');
      if (name === 'DescribeStacksCommand') return { Stacks: [{ StackName: input.StackName, StackId: `arn:aws:cloudformation:${region}:${account}:stack/${input.StackName}/native`, StackStatus: 'UPDATE_COMPLETE', Tags: [{ Key: 'org-forge:installation', Value: installationId }] }] };
      if (name === 'GetTemplateCommand') return { TemplateBody: JSON.stringify(template) };
      if (name === 'ListStackResourcesCommand') return { StackResourceSummaries: Object.entries(physicalIds).map(([LogicalResourceId, PhysicalResourceId]) => ({ LogicalResourceId, PhysicalResourceId })) };
      if (name === 'GetPipelineCommand') return { pipeline: { name: 'OrgPipeline', roleArn: role, pipelineType: 'V2', executionMode: 'QUEUED', artifactStore: { type: 'S3', location: 'artifacts-fixture',
        ...(!managed || damage === 'kms' ? { encryptionKey: { id: damage === 'kms' ? 'arn:aws:kms:us-west-2:222222222222:alias/not-a-key' : key, type: 'KMS' } } : {}) },
        stages: liveStages } };
      if (name === 'GetPipelineStateCommand') return { stageStates: [{ stageName: 'Source' }, { stageName: 'Deploy', inboundTransitionState: { enabled: damage !== 'transition' } },
        ...(options.approval ? [{ stageName: 'Foundation', inboundTransitionState: { enabled: true } }] : [])] };
      if (name === 'BatchGetProjectsCommand') return { projects: [{ name: 'OrgBuild', serviceRole: buildRole, source: { type: damage === 'build' ? 'CODECOMMIT' : 'CODEPIPELINE' }, artifacts: { type: 'CODEPIPELINE' } }] };
      if (name === 'DescribeRuleCommand') return { Name: 'ForwardedPush', State: 'ENABLED', EventPattern: JSON.stringify({ source: ['aws.codecommit'] }) };
      if (name === 'DescribeEventBusCommand') return { Name: 'org-forge-org-bus', Arn: 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge-org-bus', Policy: JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'SourceAccount', ...(template.Resources.BusPolicy.Properties!.Statement as object), ...(damage === 'bus' ? { Principal: '*' } : {}) }] }) };
      if (name === 'ListTargetsByRuleCommand') return input.NextToken ? { Targets: [{ Id: 'Pipeline', Arn: damage === 'event' ? 'arn:aws:events:us-west-2:999999999999:event-bus/Foreign' : pipelineArn, RoleArn: role }] } : { Targets: [], NextToken: 'page2' };
      if (name === 'DescribeKeyCommand') { if (managed) throw new Error('KMS access denied'); return { KeyMetadata: { KeyId: key.split('/').pop(), Arn: key, Enabled: true, KeyState: 'Enabled', KeyManager: 'CUSTOMER' } }; }
      if (name === 'ListAliasesCommand') { if (managed) throw new Error('KMS access denied'); return input.Marker ? { Aliases: [{ AliasName: damage === 'alias' ? 'alias/wrong' : 'alias/artifacts-fixture', TargetKeyId: key.split('/').pop() }] } : { Aliases: [], Truncated: true, NextMarker: 'page2' }; }
      if (name === 'GetRepositoryCommand') return { repositoryMetadata: { repositoryName: damage === 'repository' ? 'foreign' : 'organization', Arn: `arn:aws:codecommit:${region}:${account}:organization` } };
      if (name === 'DescribeRepositoriesCommand') return { repositories: [{ repositoryName: 'org-forge/payments-test', repositoryArn: `arn:aws:ecr:${region}:${account}:repository/org-forge/payments-test`, imageTagMutability: 'IMMUTABLE', encryptionConfiguration: { encryptionType: 'AES256' } }] };
      if (name === 'GetRepositoryPolicyCommand') {
        if (damage === 'ecr') return { policyText: JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 'ecr:*' }] }) };
        throw Object.assign(new Error('no policy'), { name: 'RepositoryPolicyNotFoundException' });
      }
      throw new Error(`unexpected API ${name}`);
    } };
    return { cfn: client, codepipeline: client, events: client, codebuild: client, codecommit: client, kms: client, ecr: client };
  };
  const adapter = createReadinessAdapter({ managementClient: clients('111111111111', 'us-west-2').cfn as never,
    async assumeAccount(account, region) { assumed.push(`${account}/${region}`); return clients(account, region) as never; } });
  return { adapter, calls, assumed };
}
test('SDK readiness reads exact target coordinates and exhausts rule/alias pages using no mutation API', async () => {
  const f = fixture();
  const other = { ...t, key: 'member/666666666666/eu-west-1/OrganizationPipelineStack', accountId: '666666666666', region: 'eu-west-1' };
  await f.adapter.readStack(t); await f.adapter.readStack(other);
  expect(f.assumed).toEqual(['222222222222/us-west-2', '666666666666/eu-west-1']);
  const result = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result).toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
  expect(f.calls.filter((c) => c.name === 'ListTargetsByRuleCommand')).toHaveLength(2);
  expect(f.calls.filter((c) => c.name === 'ListAliasesCommand')).toHaveLength(2);
  expect(f.calls.every((c) => /^(Get|Describe|List|BatchGet)/.test(c.name))).toBe(true);
});
test.each(['kms', 'sourceRole', 'artifact', 'build', 'event', 'bus', 'transition', 'alias', 'repository', 'ecr', 'denied'])('live %s drift/read failure cannot be reported as verified', async (damage) => {
  const f = fixture(damage);
  const result = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result).toHaveLength(1); expect(result[0].ok).toBe(false);
});

test('AWS-managed artifact encryption verifies without any KMS API permissions', async () => {
  const f = fixture('', true);
  expect(await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] }))
    .toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
  expect(f.calls.filter((c) => ['DescribeKeyCommand', 'ListAliasesCommand'].includes(c.name))).toEqual([]);
});

test('an unexpected explicit key cannot be hidden by default artifact encryption', async () => {
  const f = fixture('kms', true);
  const result = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result).toHaveLength(1); expect(result[0].ok).toBe(false);
});

test.each([false, true])('native boolean false matches the service string false (managed artifacts: %s)', async (managed) => {
  const f = fixture('', managed, { nativePolling: false });
  expect(await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] }))
    .toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
});

test.each([false, true])('live polling enabled still fails with native boolean false (managed artifacts: %s)', async (managed) => {
  const f = fixture('polling', managed, { nativePolling: false });
  const result = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result).toEqual([{ key: t.key, ok: false, detail: expect.stringMatching(/pipeline.*wiring differs/) }]);
});

test.each([false, true])('manual approval with omitted native configuration matches an empty service map (managed artifacts: %s)', async (managed) => {
  const f = fixture('', managed, { nativePolling: false, approval: { live: {} } });
  expect(await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] }))
    .toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
});

test.each<{
  name: string;
  native: Record<string, string> | null | undefined;
  live: Record<string, string> | undefined;
  ok: boolean;
}>([
  { name: 'empty native map and omitted service map match', native: {}, live: undefined, ok: true },
  { name: 'explicit empty maps match', native: {}, live: {}, ok: true },
  { name: 'matching non-empty configuration passes', native: { CustomData: 'Review organization changes' }, live: { CustomData: 'Review organization changes' }, ok: true },
  { name: 'unexpected non-empty service configuration fails', native: undefined, live: { CustomData: 'Unexpected review instructions' }, ok: false },
  { name: 'missing declared configuration fails', native: { CustomData: 'Review organization changes' }, live: {}, ok: false },
  { name: 'changed declared configuration fails', native: { CustomData: 'Review organization changes' }, live: { CustomData: 'Different instructions' }, ok: false },
  { name: 'null native configuration is not treated as omitted', native: null, live: {}, ok: false },
])('manual approval configuration: $name', async ({ native, live, ok }) => {
  const f = fixture('', true, { nativePolling: false, approval: { native, live } });
  const result = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result).toEqual([{ key: t.key, ok, detail: ok ? expect.any(String) : expect.stringMatching(/pipeline.*wiring differs/) }]);
});

test.each([
  { damage: 'polling', path: 'pipeline.stages[0].actions[0].configuration.PollForSourceChanges' },
  { damage: 'sourceRole', path: 'pipeline.stages[0].actions[0].roleArn' },
  { damage: 'artifact', path: 'pipeline.stages[1].actions[0].inputArtifacts[0].name' },
  { damage: 'kms', path: 'pipeline.artifactStore.encryptionKey.id' },
])('pipeline $damage drift identifies the differing field without dumping values', async ({ damage, path }) => {
  const f = fixture(damage, false, { nativePolling: false });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain(path);
  expect(result.detail).toContain('expected string, actual string');
  expect(result.detail).not.toContain('arn:aws:');
  expect(result.detail).not.toContain('WrongOutput');
});

test('approval mismatch diagnostics omit both declared and live configuration values', async () => {
  const f = fixture('', true, { approval: {
    native: { CustomData: 'DECLARED_VALUE_MUST_NOT_APPEAR' },
    live: { CustomData: 'LIVE_VALUE_MUST_NOT_APPEAR' },
  } });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('pipeline.stages[2].actions[0].configuration.CustomData');
  expect(result.detail).toContain('expected string, actual string');
  expect(result.detail).not.toContain('DECLARED_VALUE_MUST_NOT_APPEAR');
  expect(result.detail).not.toContain('LIVE_VALUE_MUST_NOT_APPEAR');
});

test('pipeline diagnostics distinguish null from an object without changing rejection', async () => {
  const f = fixture('', true, { approval: { native: null, live: {} } });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('pipeline.stages[2].actions[0].configuration');
  expect(result.detail).toContain('expected null, actual object');
});

test('an unexpected own constructor key is diagnosed as missing, not as an inherited function', async () => {
  const f = fixture('', true, { approval: { native: {}, live: { constructor: 'VALUE_MUST_NOT_APPEAR' } } });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('pipeline.stages[2].actions[0].configuration.constructor');
  expect(result.detail).toContain('expected undefined, actual string');
  expect(result.detail).not.toContain('VALUE_MUST_NOT_APPEAR');
});

test('response __type metadata on source, build and approval action types is not wiring drift', async () => {
  const f = fixture('', true, { actionTypeOverrides: { __type: 'ActionTypeId' }, approval: { live: {} } });
  expect(await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] }))
    .toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
});

test.each([
  ['category', 'Build'], ['owner', 'Custom'], ['provider', 'GitHub'], ['version', '2'],
])('real action-type %s drift still fails alongside response metadata', async (field, value) => {
  const f = fixture('', true, { actionTypeOverrides: { __type: 'ActionTypeId', [field]: value } });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain(`pipeline.stages[0].actions[0].actionTypeId.${field}`);
});

test('unknown action-type attributes are outside the wiring contract', async () => {
  const f = fixture('', true, { actionTypeOverrides: { unexpectedField: 'ignored' } });
  expect(await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] }))
    .toEqual([{ key: t.key, ok: true, detail: expect.any(String) }]);
});

test('a configuration key named __type is still compared, not treated as response metadata', async () => {
  const f = fixture('', true, { actionTypeOverrides: { __type: 'ActionTypeId' }, approval: {
    native: { __type: 'EXPECTED_VALUE' }, live: { __type: 'CHANGED_VALUE' },
  } });
  const [result] = await f.adapter.inspectControlPlane({ installationId, identityWork: 'none', targets: [t] });
  expect(result.ok).toBe(false);
  expect(result.detail).toContain('pipeline.stages[2].actions[0].configuration.__type');
  expect(result.detail).not.toContain('CHANGED_VALUE');
});

test('actual SDK deserialization retains action-type __type but wiring comparison accepts it', async () => {
  // Fake transport and explicit offline credentials prevent network/credential lookup.
  const client = new CodePipelineClient({ region: t.region, credentials: { accessKeyId: 'OFFLINE', secretAccessKey: 'OFFLINE' },
    requestHandler: { async handle() { return { response: { statusCode: 200,
      headers: { 'content-type': 'application/x-amz-json-1.1' }, body: Buffer.from(JSON.stringify({ pipeline: {
        name: 'Offline', roleArn: role, artifactStore: { type: 'S3', location: 'offline' },
        stages: [{ name: 'Source', actions: [{ name: 'Source', actionTypeId: {
          category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1', __type: 'ActionTypeId',
        }, configuration: { RepositoryName: 'organization', BranchName: 'main' } }] }],
      } })) } }; } },
  });
  try {
    const result = await client.send(new GetPipelineCommand({ name: 'Offline' }));
    expect(result.pipeline?.stages?.[0]?.actions?.[0]?.actionTypeId).toHaveProperty('__type', 'ActionTypeId');
    expect(() => assertPipelineWiring(result.pipeline, {
      Name: 'Offline', RoleArn: role, ArtifactStore: { Type: 'S3', Location: 'offline' },
      Stages: [{ Name: 'Source', Actions: [{ Name: 'Source', ActionTypeId: {
        Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1',
      }, Configuration: { RepositoryName: 'organization', BranchName: 'main' } }] }],
    }, t.region)).not.toThrow();
  } finally { client.destroy(); }
});
