import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  CloudFormationClient, CloudFormationServiceException, CreateChangeSetCommand, DescribeChangeSetCommand,
  DescribeStackEventsCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand,
  type DescribeChangeSetOutput, type DescribeStackEventsOutput, type Stack,
} from '@aws-sdk/client-cloudformation';
import { describe, expect, it, vi } from 'vitest';
import { nextPin, unrecordedPins, type CheckpointEntry, type PortalCheckpointReceipt } from '../lib/portal/checkpoint-record.js';
import type { PortalCheckpoint } from '../lib/portal/checkpoint-store.js';
import { executePortalClosedCreate, type PortalClosedCreateAuthorization } from '../lib/portal/closed-create.js';
import type { VerifiedPortalDeployInput } from '../lib/portal/deploy-input.js';

const stackName = 'OrgForgePortal';
const installationId = 'org-forge:111111111111:o-example123';
const accountId = '222222222222';
const region = 'eu-west-1';
const bucket = 'org-forge-artifacts-example-367cf13ced14';
const revision = 'a'.repeat(40);
const pipelineExecutionId = '12345678-1234-1234-1234-123456789012';
const path = 'templates/regional-closed.json';
const runKey = `org-forge/portal/published/v1/${installationId}/${pipelineExecutionId}/${revision}`;
const target = { installationId, managementAccountId: '111111111111', orgInfraAccountId: accountId, homeRegion: region,
  organizationName: 'example', bucket, key: `org-forge/portal/ownership/v1/${installationId}.json` };
const firstInstallEvidenceId = 'b'.repeat(64);
const roleArn = `arn:aws:iam::${accountId}:role/service/ExactApprovedPortalRole`;
const stackId = `arn:aws:cloudformation:${region}:${accountId}:stack/${stackName}/2d760c00-7118-11ee-b962-020ff7ce362d`;
const arnFor = (name: string) => `arn:aws:cloudformation:${region}:${accountId}:changeSet/${name}/ee76a649-695b-48c6-9841-a88606e40aeb`;
const tags = [{ Key: 'org-forge:installation', Value: installationId }];
const metadata = { httpStatusCode: 200, attempts: 1, totalRetryDelay: 0 };
const origin = 'f'.repeat(64);
const parameters = {
  AuthLambdaAssetBucket: bucket, AuthLambdaAssetKey: `${runKey}/assets/auth.zip`, AuthLambdaAssetObjectVersion: 'auth/1+',
  LambdaAssetBucket: bucket, LambdaAssetKey: `${runKey}/assets/python.zip`, LambdaAssetObjectVersion: 'python/2+', PortalOriginValue: origin,
};
const ref = (Ref: string) => ({ Ref });
const att = (id: string, key: string) => ({ 'Fn::GetAtt': [id, key] });
const join = (...parts: unknown[]) => ({ 'Fn::Join': ['', parts] });
const lambda = (Handler: string, node = false, payer = false) => ({ Type: 'AWS::Lambda::Function', Properties: {
  Handler, Runtime: node ? 'nodejs22.x' : 'python3.14', Code: {
    S3Bucket: ref(node ? 'AuthLambdaAssetBucket' : 'LambdaAssetBucket'), S3Key: ref(node ? 'AuthLambdaAssetKey' : 'LambdaAssetKey'),
    S3ObjectVersion: ref(node ? 'AuthLambdaAssetObjectVersion' : 'LambdaAssetObjectVersion'),
  }, ...(payer ? { FunctionName: 'OrgForgePortalPayerReader' } : {
    Environment: { Variables: { PORTAL_ACCESS_MODE: 'closed', PORTAL_ORIGIN_VALUE: ref('PortalOriginValue') } },
  }),
} });
// A plain closed graph for root tests, where CDK synthesis is disabled. The nested test
// separately checks the actual generated graph, including mutations of it.
function ingressFixture() {
  const api = ref('Api');
  const partition = ref('AWS::Partition');
  const regionAccount = 'eu-west-1:222222222222';
  const group: Record<string, { Type: string; Properties: object; DependsOn?: string[] }> = {};
  const register = (name: string, Type: string, Properties: object, DependsOn?: string[]) => {
    group[name] = { Type, Properties, ...(DependsOn ? { DependsOn } : {}) };
  };
  const dependencies: string[] = [];
  const permit = (id: string, fn: object, tail: unknown[]) => register(id, 'AWS::Lambda::Permission', {
    Action: 'lambda:InvokeFunction', FunctionName: fn, Principal: 'apigateway.amazonaws.com',
    SourceArn: join('arn:', partition, `:execute-api:${regionAccount}:`, api, ...tail),
  });
  register('Api', 'AWS::ApiGateway::RestApi', { EndpointConfiguration: { Types: ['REGIONAL'] }, Name: 'Api' });
  for (const [id, handler] of [['OriginGate', 'ActualOriginAuthorizer'], ['SessionGate', 'ActualSessionAuthorizer']]) {
    const arn = att(handler, 'Arn');
    const field = (i: number) => ({ 'Fn::Select': [i, { 'Fn::Split': [':', arn] }] });
    register(id, 'AWS::ApiGateway::Authorizer', { Name: id, Type: 'REQUEST', RestApiId: api, AuthorizerResultTtlInSeconds: 0,
      IdentitySource: 'method.request.header.X-Portal-Origin', AuthorizerUri: join('arn:', field(1), ':apigateway:', field(3),
        ':lambda:path/2015-03-31/functions/', arn, '/invocations') });
    permit(`${id}Permission`, arn, ['/authorizers/', ref(id)]);
  }
  const root = att('Api', 'RootResourceId');
  const pathIds = new Map<string, object>([['/', root]]);
  for (const [i, route] of ['/', '/auth', '/auth/login', '/auth/saml', '/auth/saml/acs', '/auth/logout', '/api', '/api/accounts',
    '/api/cost', '/api/pipelines', '/api/projects'].entries()) {
    if (route !== '/') {
      const [, parent, part] = /^(.*)\/([^/]+)$/.exec(route)!;
      register(`Resource${i}`, 'AWS::ApiGateway::Resource', { ParentId: pathIds.get(parent || '/'), PathPart: part, RestApiId: api });
      pathIds.set(route, ref(`Resource${i}`));
      dependencies.push(`Resource${i}`);
    }
    if (route === '/auth/saml') continue;
    const auth = route.startsWith('/auth');
    const HttpMethod = route.endsWith('/acs') || route.endsWith('/logout') ? 'POST' : 'GET';
    const fn = att(auth ? 'ActualAuthRouter' : 'ActualApiRouter', 'Arn');
    register(`Method${i}`, 'AWS::ApiGateway::Method', { AuthorizationType: 'CUSTOM', AuthorizerId: ref(auth ? 'OriginGate' : 'SessionGate'),
      HttpMethod, ResourceId: pathIds.get(route), RestApiId: api, Integration: { IntegrationHttpMethod: 'POST', Type: 'AWS_PROXY',
        Uri: join('arn:', partition, ':apigateway:eu-west-1:lambda:path/2015-03-31/functions/', fn, '/invocations') } });
    dependencies.push(`Method${i}`);
    permit(`Method${i}Permission`, fn, ['/', ref('ApiStage'), `/${HttpMethod}${route}`]);
  }
  register('ApiDeployment', 'AWS::ApiGateway::Deployment', { Description: 'Automatically created by the RestApi construct', RestApiId: api }, dependencies);
  register('ApiStage', 'AWS::ApiGateway::Stage', { CacheClusterEnabled: false, DeploymentId: ref('ApiDeployment'), RestApiId: api,
    StageName: 'prod', TracingEnabled: false, MethodSettings: [
      { DataTraceEnabled: false, HttpMethod: '*', LoggingLevel: 'OFF', ResourcePath: '/*' },
      { DataTraceEnabled: false, HttpMethod: '*', ResourcePath: '/*', ThrottlingBurstLimit: 5000, ThrottlingRateLimit: 10000 },
    ] });
  return group;
}
function closedTemplate() {
  return { Parameters: { ...Object.fromEntries(Object.keys(parameters).map(k => [k, { Type: 'String' }])),
    PortalOriginValue: { Type: 'String', NoEcho: true, AllowedPattern: '^[0-9a-f]{64}$' } }, Resources: {
    ActualOriginAuthorizer: lambda('portal_api.authorizer.origin_handler'),
    ActualSessionAuthorizer: lambda('index.sessionAuthorizer', true),
    ActualAuthRouter: lambda('index.authHandler', true),
    ActualApiRouter: lambda('portal_api.main.lambda_handler'),
    ActualPayerReader: lambda('portal_api.cost_reader.lambda_handler', false, true),
    StaticBucket: { Type: 'AWS::S3::Bucket', Properties: {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    } },
    ...ingressFixture(),
  } };
}
type Command = CreateChangeSetCommand | DescribeChangeSetCommand | DescribeStacksCommand | GetTemplateCommand |
  ExecuteChangeSetCommand | DescribeStackEventsCommand;
type Transition = Exclude<CheckpointEntry['event'], { kind: 'first-install' }>;
const receipt = (n: number) => ({ versionId: `v/${n}`, eTag: `"journal-${n}"` });
const sha = (bytes: Buffer | string, encoding: 'hex' | 'base64' = 'hex') => createHash('sha256').update(bytes).digest(encoding);
const missing = () => new CloudFormationServiceException({ name: 'ValidationError', $fault: 'client',
  $metadata: { httpStatusCode: 400, attempts: 1, totalRetryDelay: 0 }, message: 'Stack with id OrgForgePortal does not exist' });
type OfflineRequest = { hostname: string; headers: Record<string, string>; body?: unknown };

function offlineSdk(handle: (request: OfflineRequest) => Promise<ReturnType<typeof xml>>) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() };
  const sdk = new CloudFormationClient({ region, maxAttempts: 3, cacheMiddleware: true, logger,
    httpAuthSchemeProvider: () => [{ schemeId: 'test#offline' }],
    httpAuthSchemes: [{ schemeId: 'test#offline', identityProvider: () => async () => ({}),
      signer: { sign: async <T>(request: T) => request } }], requestHandler: { handle },
  });
  return { sdk, logger };
}

function xml(statusCode: number, body: string) {
  return { response: { statusCode, headers: { 'content-type': 'text/xml' }, body: Readable.from([body]) } };
}

function nativeError(status: number, code: string, message: string) {
  return xml(status, `<ErrorResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/">` +
    `<Error><Type>${status < 500 ? 'Sender' : 'Receiver'}</Type><Code>${code}</Code><Message>${message}</Message></Error>` +
    '<RequestId>fixture</RequestId></ErrorResponse>');
}

function fixture(overrides: {
  template?: object; producerText?: (text: string) => string; absence?: () => unknown; create?: object; execute?: unknown;
  sendExecute?: (cmd: ExecuteChangeSetCommand) => Promise<unknown>; review?: Partial<Stack>;
  settled?: Partial<Stack> | (() => Partial<Stack>);
  change?: (token: string | undefined, executed: boolean) => Partial<DescribeChangeSetOutput>;
  events?: (token: string | undefined, defaults: NonNullable<DescribeStackEventsOutput['StackEvents']>) => Partial<DescribeStackEventsOutput>;
  readTemplate?: (executed: boolean) => string; failWrite?: Transition['kind']; lieWrite?: Transition['kind'];
  lieRead?: (calls: number, current: PortalCheckpoint) => PortalCheckpoint; denyApprovalAt?: number; initial?: PortalCheckpoint;
} = {}, senderOverride?: Pick<CloudFormationClient, 'send'>) {
  const template = overrides.template ?? closedTemplate();
  const text = JSON.stringify(template, null, 2);
  const bytes = Buffer.from(overrides.producerText?.(text) ?? text);
  const calls: Command[] = [];
  const timeline: string[] = [];
  const writes: Transition[] = [];
  let reads = 0;
  let approvals = 0;
  let current: PortalCheckpoint = overrides.initial ?? { receipt: receipt(0), record: {
    version: 1, target, firstInstallEvidenceId, stacks: unrecordedPins(),
  } };
  const journal = {
    async readCurrent() { timeline.push('read'); return structuredClone(overrides.lieRead?.(++reads, current) ?? current); },
    async advance(expected: PortalCheckpointReceipt, transition: Transition) {
      expect(expected).toEqual(current.receipt);
      timeline.push(transition.kind);
      writes.push(transition);
      if (overrides.failWrite === transition.kind) throw new Error(`private journal diagnostics ${origin}`);
      const pin = nextPin(current.record.target, current.record.stacks.regional, structuredClone(transition));
      if (!pin) throw new Error('fixture journal rejected transition');
      const next = { receipt: receipt(writes.length), record: { ...current.record, stacks: { ...current.record.stacks, regional: pin } } };
      if (overrides.lieWrite !== transition.kind) current = next;
      return structuredClone(next);
    },
  };
  let changeSetId = '';
  let changeSetName = '';
  let executeToken = '';
  let started = 0;
  let executed = 0;
  let supplied = Object.entries(parameters).map(([ParameterKey, value]) => ({ ParameterKey,
    ParameterValue: ParameterKey === 'PortalOriginValue' ? '*****' : value }));
  const changes = Object.entries((template as ReturnType<typeof closedTemplate>).Resources ?? {}).map(([LogicalResourceId, r]) => ({
    Type: 'Resource' as const, ResourceChange: { Action: 'Add' as const, LogicalResourceId, ResourceType: r.Type },
  }));
  const sender: Pick<CloudFormationClient, 'send'> = senderOverride ?? { send: (async (cmd: Command, options: unknown) => {
    expect(options).toEqual({});
    calls.push(cmd);
    timeline.push(cmd.constructor.name);
    if (cmd instanceof DescribeStacksCommand && cmd.input.StackName === stackName) {
      if (overrides.absence) return overrides.absence();
      throw missing();
    }
    if (cmd instanceof CreateChangeSetCommand) {
      started = Date.now();
      changeSetName = cmd.input.ChangeSetName!;
      changeSetId = arnFor(changeSetName);
      supplied = cmd.input.Parameters!.map(({ ParameterKey, ParameterValue }) => ({ ParameterKey: ParameterKey!,
        ParameterValue: ParameterKey === 'PortalOriginValue' ? '*****' : ParameterValue! }));
      return { $metadata: metadata, Id: changeSetId, StackId: stackId, ...overrides.create };
    }
    if (cmd instanceof DescribeChangeSetCommand) {
      expect(cmd.input).toMatchObject({ ChangeSetName: changeSetId, StackName: stackId });
      return { $metadata: metadata, ChangeSetName: changeSetName, ChangeSetId: changeSetId, StackId: stackId, StackName: stackName,
        IncludeNestedStacks: false, Status: 'CREATE_COMPLETE', ExecutionStatus: executed ? 'EXECUTE_COMPLETE' : 'AVAILABLE',
        CreationTime: new Date(started), Tags: tags, Parameters: supplied, Capabilities: ['CAPABILITY_NAMED_IAM'], Changes: changes,
        ...overrides.change?.(cmd.input.NextToken, !!executed) };
    }
    if (cmd instanceof DescribeStacksCommand) {
      expect(cmd.input).toEqual({ StackName: stackId });
      return { $metadata: metadata, Stacks: [{ StackName: stackName, StackId: stackId, CreationTime: new Date(started),
        ...(executed ? { StackStatus: 'CREATE_COMPLETE', ChangeSetId: changeSetId, Parameters: supplied, Tags: tags, RoleARN: roleArn,
          ...(typeof overrides.settled === 'function' ? overrides.settled() : overrides.settled) } : { StackStatus: 'REVIEW_IN_PROGRESS', ...overrides.review }),
      }] };
    }
    if (cmd instanceof GetTemplateCommand) {
      expect(cmd.input).toEqual({ StackName: stackId, TemplateStage: 'Original', ...(executed ? {} : { ChangeSetName: changeSetId }) });
      return { $metadata: metadata, StagesAvailable: ['Original'], TemplateBody: overrides.readTemplate?.(!!executed) ?? JSON.stringify(template) };
    }
    if (cmd instanceof ExecuteChangeSetCommand) {
      expect(cmd.input).toMatchObject({ ChangeSetName: changeSetId, StackName: stackId, DisableRollback: true });
      executeToken = cmd.input.ClientRequestToken!;
      executed = Date.now();
      if (overrides.execute) throw overrides.execute;
      if (overrides.sendExecute) return overrides.sendExecute(cmd);
      return { $metadata: metadata };
    }
    if (cmd instanceof DescribeStackEventsCommand) {
      expect(cmd.input.StackName).toBe(stackId);
      const root = { StackId: stackId, StackName: stackName, LogicalResourceId: stackName, PhysicalResourceId: stackId,
        ResourceType: 'AWS::CloudFormation::Stack', ClientRequestToken: executeToken, Timestamp: new Date(executed) };
      const events = [{ ...root, EventId: 'complete', ResourceStatus: 'CREATE_COMPLETE' as const },
        { ...root, EventId: 'start', ResourceStatus: 'CREATE_IN_PROGRESS' as const }];
      return { $metadata: metadata, StackEvents: events, ...overrides.events?.(cmd.input.NextToken, events) };
    }
    throw new Error('unexpected command');
  }) as CloudFormationClient['send'] };
  const input = {
    copyBuildFile(selected: string) { expect(selected).toBe(path); return bytes; },
    copyBindings: () => ({ installationId, orgInfraAccountId: accountId, homeRegion: region, revision, mode: 'closed' }),
  } as unknown as VerifiedPortalDeployInput;
  const authorization: PortalClosedCreateAuthorization = { phase: 'regional-closed-create', target, firstInstallEvidenceId,
    pipelineExecutionId, approvedRevision: revision, scope: { accountId, region, sender }, roleArn, journal,
    input, templateReceipt: { bucket, key: `${runKey}/${path}`, versionId: 'v/1+opaque=&%?#', contentLength: bytes.length,
      checksumSHA256: sha(bytes, 'base64') }, parameters,
    async verifyCurrent() { return ++approvals === overrides.denyApprovalAt ? 'denied' : 'verified'; },
  };
  return { authorization, calls, writes, timeline, read: () => current,
    apply: (changes: Record<string, unknown> = {}) => executePortalClosedCreate({ ...authorization, ...changes }) };
}

describe('closed regional CREATE', () => {
  it('journals and re-reads exact CREATE intent, records native ARNs before Execute, and promotes only after settled readback', async () => {
    const f = fixture();
    const result = await f.apply();
    const create = f.calls.find(c => c instanceof CreateChangeSetCommand)!.input;
    const execute = f.calls.find(c => c instanceof ExecuteChangeSetCommand)!.input;
    expect(create).toEqual({ StackName: 'OrgForgePortal', ChangeSetName: expect.stringMatching(/^org-forge-portal-create-[0-9a-f]{64}$/),
      ClientToken: expect.stringMatching(/^org-forge-portal-create-token-[0-9a-f]{64}$/), ChangeSetType: 'CREATE', RoleARN: roleArn, IncludeNestedStacks: false,
      Capabilities: ['CAPABILITY_NAMED_IAM'], Tags: tags,
      TemplateURL: `https://${bucket}.s3.${region}.amazonaws.com/org-forge/portal/published/v1/org-forge%3A111111111111%3Ao-example123/${pipelineExecutionId}/${revision}/templates/regional-closed.json?versionId=v%2F1%2Bopaque%3D%26%25%3F%23`,
      Parameters: Object.entries(parameters).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })),
    });
    expect(execute).toEqual({ StackName: stackId, ChangeSetName: arnFor(create.ChangeSetName!),
      DisableRollback: true, ClientRequestToken: expect.stringMatching(/^org-forge-portal-execute-[0-9a-f]{64}$/) });
    expect(execute.ClientRequestToken).not.toBe(create.ClientToken);
    expect(f.writes).toEqual([
      { kind: 'begin-create', slot: 'regional', intent: { approvedRevision: revision, templateSha256: Buffer.from(f.authorization.templateReceipt.checksumSHA256, 'base64').toString('hex'),
        requestSha256: expect.stringMatching(/^[0-9a-f]{64}$/), changeSetName: create.ChangeSetName, createClientToken: create.ClientToken,
        executeClientRequestToken: execute.ClientRequestToken } },
      { kind: 'record-create', slot: 'regional', stackId, changeSetId: execute.ChangeSetName },
      { kind: 'promote-create', slot: 'regional', stackId, changeSetId: execute.ChangeSetName },
    ]);
    expect(JSON.stringify(f.writes)).not.toContain(origin);
    expect(JSON.stringify(result)).not.toContain(origin);
    expect(result).toEqual({ stackId, changeSetId: execute.ChangeSetName, checkpointReceipt: receipt(3) });
    expect(f.read().record.stacks.regional.state).toBe('owned');
    expect(f.timeline).toEqual(['read', 'DescribeStacksCommand', 'begin-create', 'read', 'DescribeStacksCommand', 'read', 'CreateChangeSetCommand', 'record-create', 'read',
      'DescribeChangeSetCommand', 'GetTemplateCommand', 'DescribeStacksCommand', 'read', 'ExecuteChangeSetCommand', 'DescribeStacksCommand',
      'DescribeChangeSetCommand', 'GetTemplateCommand', 'DescribeStackEventsCommand', 'promote-create', 'read']);
  });

  it('derives the name and both tokens from the same canonical immutable request without collisions for changed inputs', async () => {
    const outcomes: Extract<Transition, { kind: 'begin-create' }>['intent'][] = [];
    for (const [patch, template] of [
      [{}, undefined], [{ parameters: Object.fromEntries(Object.entries(parameters).reverse()) }, undefined],
      [{ parameters: { ...parameters, PortalOriginValue: 'e'.repeat(64) } }, undefined],
      [{ parameters: { ...parameters, LambdaAssetObjectVersion: 'another-zip-version' } }, undefined],
      [{ templateReceipt: { ...fixture().authorization.templateReceipt, versionId: 'other-version' } }, undefined],
      [{ roleArn: `arn:aws:iam::${accountId}:role/AnotherIndependentlyApprovedRole` }, undefined],
      [{}, { ...closedTemplate(), Description: 'different approved bytes' }],
    ] as const) {
      const f = fixture({ execute: new Error(origin), template });
      await expect(f.apply(patch)).rejects.toThrow(/^portal closed create: execute-uncertain$/);
      outcomes.push((f.writes[0] as Extract<Transition, { kind: 'begin-create' }>).intent);
      expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
      // A fresh invocation cannot resume this pending receipt, even for the same run.
      await expect(f.apply()).rejects.toThrow(/^portal closed create: checkpoint$/);
      expect(f.calls.filter(c => c instanceof ExecuteChangeSetCommand)).toHaveLength(1);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
    for (const field of ['requestSha256', 'changeSetName', 'createClientToken', 'executeClientRequestToken'] as const) {
      expect(new Set(outcomes.map(intent => intent[field])).size, field).toBe(6);
    }
  });

  it.each([
    { phase: 'regional-active' }, { templateURL: 'https://attacker.example/anything' }, { slot: 'edge' },
    { roleArn: 'arn:aws:iam::333333333333:role/Foreign' }, { pipelineExecutionId: 'bad' }, { approvedRevision: 'c'.repeat(40) },
    { scope: { ...fixture().authorization.scope, region: 'us-east-1' } },
    { templateReceipt: { ...fixture().authorization.templateReceipt, key: `${runKey}/templates/regional-bound-closed.json` } },
    { templateReceipt: { ...fixture().authorization.templateReceipt, key: `${runKey.replace(pipelineExecutionId, 'another-run')}/${path}` } },
    { templateReceipt: { ...fixture().authorization.templateReceipt, bucket: 'foreign-bucket' } },
    { templateReceipt: { ...fixture().authorization.templateReceipt, versionId: 'null' } },
    { templateReceipt: { ...fixture().authorization.templateReceipt, checksumSHA256: 'b'.repeat(43) + '=' } },
    { parameters: { ...parameters, PortalSamlIssuer: 'not-a-closed-param' } },
    { parameters: { ...parameters, PortalOriginValue: { UsePreviousValue: true } } },
    { parameters: { ...parameters, PortalOriginValue: undefined } },
    { parameters: { ...parameters, LambdaAssetKey: `${runKey}/assets/auth.zip` } },
  ])('denies unapproved request %j before journal or native I/O', async (patch) => {
    const f = fixture();
    await expect(f.apply(patch)).rejects.toThrow(/^portal closed create: approval$/);
    expect(f.timeline).toEqual([]);
  });

  it.each(['active handler', 'decoy marker', 'additional handler', 'wrong ZIP ref', 'nested stack', 'macro', 'default parameter', 'secret output'])
  ('rejects matching checksummed bytes that do not prove initial closure: %s', async (kind) => {
    const template: Record<string, any> = closedTemplate();
    const router = template.Resources.ActualAuthRouter.Properties;
    if (kind === 'active handler') router.Environment.Variables.PORTAL_ACCESS_MODE = 'active';
    if (kind === 'decoy marker') { delete router.Environment; template.Metadata = { PORTAL_ACCESS_MODE: 'closed' }; }
    if (kind === 'additional handler') template.Resources.NewActive = lambda('unknown.handler');
    if (kind === 'wrong ZIP ref') router.Code.S3ObjectVersion = ref('LambdaAssetObjectVersion');
    if (kind === 'nested stack') template.Resources.Nested = { Type: 'AWS::CloudFormation::Stack' };
    if (kind === 'macro') template.Transform = 'AWS::Include';
    if (kind === 'default parameter') template.Parameters.PortalOriginValue.Default = origin;
    if (kind === 'secret output') template.Outputs = { Leaked: { Value: ref('PortalOriginValue') } };
    const f = fixture({ template });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: approval$/);
    expect(f.timeline).toEqual([]);
  });

  it.each(['named', 'empty response', 'untyped not found', 'access denied', 'retried not found'])
  ('never creates on unproven native absence (%s)', async (kind) => {
    const f = fixture({ absence() {
      if (kind === 'named') return { $metadata: metadata, Stacks: [{ StackId: stackId, StackName: stackName, StackStatus: 'REVIEW_IN_PROGRESS' }] };
      if (kind === 'empty response') return { $metadata: metadata, Stacks: [] };
      if (kind === 'untyped not found') throw Object.assign(new Error(missing().message), { name: 'ValidationError' });
      if (kind === 'retried not found') { const error = missing(); error.$metadata.attempts = 2; throw error; }
      throw new Error(`private SDK message ${origin}`);
    } });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: native-absence$/);
    expect(f.calls.map(c => c.constructor)).toEqual([DescribeStacksCommand]);
    expect(f.writes).toEqual([]);
  });

  it('stops untouched if a named stack appears while the intent is being persisted', async () => {
    let reads = 0;
    const f = fixture({ absence() {
      if (++reads === 1) throw missing();
      return { $metadata: metadata, Stacks: [{ StackId: stackId, StackName: stackName, StackStatus: 'REVIEW_IN_PROGRESS' }] };
    } });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: native-absence$/);
    expect(f.calls.map(c => c.constructor)).toEqual([DescribeStacksCommand, DescribeStacksCommand]);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create']);
  });

  it.each(['wrong genesis', 'wrong target', 'missing genesis', 'prior pin'])('requires a current independent genesis and unrecorded slot: %s', async (kind) => {
    const base = fixture().read();
    const initial = { ...base, record: { ...base.record,
      ...(kind === 'wrong genesis' ? { firstInstallEvidenceId: 'c'.repeat(64) } : {}),
      ...(kind === 'missing genesis' ? { firstInstallEvidenceId: '' } : {}),
      ...(kind === 'wrong target' ? { target: { ...target, key: 'another-journal' } } : {}),
      ...(kind === 'prior pin' ? { stacks: { ...base.record.stacks, regional: { state: 'owned', stackId } } } : {}),
    } } as PortalCheckpoint;
    const f = fixture({ initial });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: checkpoint$/);
    expect(f.calls).toEqual([]);
    expect(f.writes).toEqual([]);
  });

  it.each(['begin-create', 'record-create', 'promote-create'] as const)('denies uncertain %s even if write returned an apparent receipt', async (kind) => {
    const f = fixture({ lieWrite: kind });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: checkpoint$/);
    expect(f.calls.some(c => c instanceof CreateChangeSetCommand)).toBe(kind !== 'begin-create');
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(kind === 'promote-create');
    expect(f.read().record.stacks.regional.state).not.toBe('owned');
  });

  it.each(['begin-create', 'record-create', 'promote-create'] as const)('stops on failed journal %s and hides diagnostics', async (kind) => {
    const f = fixture({ failWrite: kind });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: checkpoint$/);
    expect(f.writes.at(-1)?.kind).toBe(kind);
    expect(f.calls.filter(c => c instanceof ExecuteChangeSetCommand)).toHaveLength(kind === 'promote-create' ? 1 : 0);
  });

  it.each([{ StackId: undefined }, { StackId: `${stackId}/extra` }, { Id: arnFor('different') },
    { $metadata: { httpStatusCode: 200, attempts: 2 } }])('never adopts an uncertain mutation response %j', async (create) => {
    const f = fixture({ create });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: create-uncertain$/);
    expect(f.calls.map(c => c.constructor)).toEqual([DescribeStacksCommand, DescribeStacksCommand, CreateChangeSetCommand]);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create']);
  });

  it.each([
    { ChangeSetId: arnFor('another') }, { StackId: `${stackId}9` }, { StackName: 'Other' },
    { IncludeNestedStacks: true }, { ParentChangeSetId: 'unexpected' }, { RootChangeSetId: 'unexpected' },
    { ImportExistingResources: true }, { NotificationARNs: ['arn:aws:sns:eu-west-1:222222222222:foreign'] },
    { RollbackConfiguration: { MonitoringTimeInMinutes: 60 } }, { DeploymentConfig: { Mode: 'EXPRESS' } },
    { ExecutionStatus: 'OBSOLETE' }, { Status: 'FAILED', StatusReason: origin }, { CreationTime: new Date(NaN) },
    { CreationTime: new Date(0) }, { CreationTime: new Date('2999-01-01') }, { CreationTime: '2026-12-30' },
    { Tags: [{ Key: tags[0].Key, Value: 'foreign' }] }, { Capabilities: ['CAPABILITY_AUTO_EXPAND'] },
    { Parameters: [] }, { Parameters: [{ ParameterKey: 'PortalOriginValue', ParameterValue: '**' }] },
    { Changes: [{ Type: 'Resource', ResourceChange: { Action: 'Modify', LogicalResourceId: 'StaticBucket', ResourceType: 'AWS::S3::Bucket' } }] },
    { Changes: [{ Type: 'Resource', ResourceChange: { Action: 'Add', LogicalResourceId: 'StaticBucket', ResourceType: 'AWS::S3::Bucket', Replacement: 'True' } }] },
    { Changes: [{ Type: 'Resource', ResourceChange: { Action: 'Add', LogicalResourceId: 'StaticBucket', ResourceType: 'AWS::S3::Bucket', ChangeSetId: 'nested' } }] },
    { Changes: [] },
  ])('never executes inconsistent change set evidence %j', async (change) => {
    const f = fixture({ change: () => change as Partial<DescribeChangeSetOutput> });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: change-set$/);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
  });

  it.each(['unexpected parameter', 'wrong visible parameter', 'previous value', 'resolved value', 'wrong mask', 'unmasked secret'])
  ('matches every change-set parameter, including an exact pinned mask (%s)', async (kind) => {
    const values = Object.entries(parameters).map(([ParameterKey, value]) => ({ ParameterKey,
      ParameterValue: ParameterKey === 'PortalOriginValue' ? '*****' : value }));
    if (kind === 'unexpected parameter') values.push({ ParameterKey: 'Unapproved', ParameterValue: 'value' });
    if (kind === 'wrong visible parameter') values[0].ParameterValue = 'foreign';
    if (kind === 'previous value') Object.assign(values[0], { UsePreviousValue: true });
    if (kind === 'resolved value') Object.assign(values[0], { ResolvedValue: 'unknown' });
    if (kind === 'wrong mask') values[6].ParameterValue = '****';
    if (kind === 'unmasked secret') values[6].ParameterValue = '0'.repeat(64);
    const f = fixture({ change: () => ({ Parameters: values }) });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: change-set$/);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
  });

  it.each([{ RoleARN: 'wrong-role' }, { StackStatus: 'CREATE_IN_PROGRESS' }, { StackId: `${stackId}other` },
    { Tags: [{ Key: tags[0].Key, Value: 'unowned' }] }])('does not execute outside the exact untouched review stack %j', async (review) => {
    const f = fixture({ review: review as Partial<Stack> });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: review-stack$/);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
  });

  it('does not execute when the original change set template differs', async () => {
    const f = fixture({ readTemplate: () => JSON.stringify({ ...closedTemplate(), Description: origin }) });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: change-set$/);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
  });

  it('rejects duplicate keys in the authoritative producer bytes even under an exact publisher checksum', async () => {
    const f = fixture({ producerText: text => text.replace('"Resources": {', '"Resources": {}, "\\u0052esources": {') });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: approval$/);
    expect(f.timeline).toEqual([]);
  });

  it('rejects duplicate keys in an otherwise semantically matching native original', async () => {
    const f = fixture({ readTemplate: () => JSON.stringify(closedTemplate()).replace('"Resources":{', '"Resources":{},"\\u0052esources":{') });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: change-set$/);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
  });

  it.each([1, 2, 3, 4])('stops if host approval is stale at gate %i', async (denyApprovalAt) => {
    const f = fixture({ denyApprovalAt });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: approval$/);
    expect(f.calls.some(c => c instanceof CreateChangeSetCommand)).toBe(denyApprovalAt >= 3);
    expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(denyApprovalAt === 4);
    expect(f.writes.some(w => w.kind === 'promote-create')).toBe(false);
  });

  it.each(['other token', 'wrong stack', 'missing start', 'future event', 'stale event', 'wrong physical ID', 'conflicting root', 'repeated page',
    'foreign resource event', 'incorrect resource type', 'foreign resource operation'])
  ('does not promote without unambiguous token-correlated native CREATE events (%s)', async (kind) => {
    const f = fixture({ events: (_, defaults) => {
      const [end, start] = defaults;
      if (kind === 'other token') return { StackEvents: [{ ...end, ClientRequestToken: 'wrong' }, start] };
      if (kind === 'wrong stack') return { StackEvents: [{ ...end, StackId: 'wrong' }, start] };
      if (kind === 'missing start') return { StackEvents: [end] };
      if (kind === 'future event') return { StackEvents: [{ ...end, Timestamp: new Date('2999-01-01') }, start] };
      if (kind === 'stale event') return { StackEvents: [end, { ...start, Timestamp: new Date(0) }] };
      if (kind === 'wrong physical ID') return { StackEvents: [{ ...end, PhysicalResourceId: 'wrong' }, start] };
      if (kind === 'conflicting root') return { StackEvents: [end, start, { ...end, EventId: 'failure', ResourceStatus: 'CREATE_FAILED' }] };
      if (kind === 'foreign resource event' || kind === 'incorrect resource type' || kind === 'foreign resource operation') {
        return { StackEvents: [end, { ...start, EventId: 'other', LogicalResourceId: kind === 'foreign resource event' ? 'OtherBucket' : 'StaticBucket',
          PhysicalResourceId: 'bucket', ResourceType: kind === 'incorrect resource type' ? 'AWS::Lambda::Function' : 'AWS::S3::Bucket',
          ClientRequestToken: kind === 'foreign resource operation' ? 'wrong' : start.ClientRequestToken }, start] };
      }
      return { StackEvents: [end], NextToken: 'repeat' };
    } });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: outcome$/);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
  });

  it.each([{ RoleARN: undefined }, { RoleARN: 'wrong-role' }, { Tags: [] }, { StackStatus: 'UPDATE_COMPLETE' },
    { ChangeSetId: arnFor('other') }, { LastUpdatedTime: new Date() }])('does not promote a settled stack with divergent evidence %j', async (settled) => {
    const f = fixture({ settled: settled as Partial<Stack> });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: outcome$/);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
  });

  it('does not promote when the settled original template differs', async () => {
    const f = fixture({ readTemplate: (executed) => JSON.stringify(executed ? { ...closedTemplate(), Description: 'changed' } : closedTemplate()) });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: outcome$/);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
  });

  it('reads all pages of changes and event history before executing or promoting', async () => {
    const row = ([LogicalResourceId, r]: [string, { Type: string }]) => ({ Type: 'Resource' as const,
      ResourceChange: { Action: 'Add' as const, LogicalResourceId, ResourceType: r.Type } });
    const entries = Object.entries(closedTemplate().Resources);
    const f = fixture({ change: (token, executed) => executed ? {} : token ? { Changes: entries.slice(1).map(row) } :
      { Changes: entries.slice(0, 1).map(row), NextToken: 'changes-2' },
    events: (token, [end, start]) => token ? { StackEvents: [start] } : { StackEvents: [end], NextToken: 'events-2' } });
    await expect(f.apply()).resolves.toMatchObject({ stackId });
    expect(f.calls.filter(c => c instanceof DescribeChangeSetCommand).map(c => c.input.NextToken)).toEqual([undefined, 'changes-2', undefined]);
    expect(f.calls.filter(c => c instanceof DescribeStackEventsCommand).map(c => c.input.NextToken)).toEqual([undefined, 'events-2']);
  });

  it('refuses a changed checkpoint after exact native review even with the same regional pin', async () => {
    const f = fixture({ lieRead: (_reads, current) => {
      const pin = current.record.stacks.regional;
      return pin.state === 'pending' && pin.stackId && f.calls.some(c => c instanceof GetTemplateCommand) ?
        { ...current, receipt: receipt(77) } : current;
    } });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: checkpoint$/);
    expect(f.calls.filter(c => c instanceof ExecuteChangeSetCommand)).toHaveLength(0);
  });

  it.each(['receipt', 'intent'] as const)('rejects changed begin %s after second absence and approval, before native CREATE', async (drift) => {
    let rechecks = 0;
    const f = fixture({ lieRead: (_reads, current) => {
      const pin = current.record.stacks.regional;
      if (rechecks !== 2 || pin.state !== 'pending' || pin.stackId) return current;
      if (drift === 'receipt') return { ...current, receipt: receipt(88) };
      return { ...current, record: { ...current.record, stacks: { ...current.record.stacks,
        regional: { state: 'pending', intent: { ...pin.intent, requestSha256: '3'.repeat(64) } },
      } } };
    } });
    await expect(f.apply({ async verifyCurrent() { rechecks++; return 'verified'; } })).rejects.toThrow(/^portal closed create: checkpoint$/);
    expect(f.calls.map(c => c.constructor)).toEqual([DescribeStacksCommand, DescribeStacksCommand]);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create']);
  });

  it('rejects more than eight event pages even when the last page could contain the required start', async () => {
    const f = fixture({ events: (token, [end, start]) => {
      const page = Number(token ?? 1);
      return page === 9 ? { StackEvents: [start] } : {
        StackEvents: [page === 1 ? end : { ...end, EventId: `resource-${page}`, ResourceType: 'AWS::S3::Bucket',
          LogicalResourceId: 'StaticBucket', PhysicalResourceId: 'test-bucket' }], NextToken: String(page + 1),
      };
    } });
    await expect(f.apply()).rejects.toThrow(/^portal closed create: outcome$/);
    expect(f.calls.filter(c => c instanceof DescribeStackEventsCommand)).toHaveLength(8);
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
  });

  it('bounds pending discovery and never executes a perpetually pending change set', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ change: () => ({ Status: 'CREATE_IN_PROGRESS', ExecutionStatus: 'UNAVAILABLE' }) });
      const result = f.apply().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toEqual(new Error('portal closed create: change-set'));
      expect(f.calls.filter(c => c instanceof DescribeChangeSetCommand)).toHaveLength(60);
      expect(f.calls.some(c => c instanceof ExecuteChangeSetCommand)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('bounds a perpetually pending native stack after the one Execute without promoting', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ settled: { StackStatus: 'CREATE_IN_PROGRESS' } });
      const result = f.apply().catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await result).toEqual(new Error('portal closed create: outcome'));
      expect(f.calls.filter(c => c instanceof DescribeStacksCommand && c.input.StackName === stackId)).toHaveLength(181);
      expect(f.calls.filter(c => c instanceof ExecuteChangeSetCommand)).toHaveLength(1);
      expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create']);
    } finally { vi.useRealTimers(); }
  });
});

describe('CloudFormation Query SDK without credential or network providers', () => {
  it('promotes a complete pinned Query XML CREATE using semantic Original JSON equality', async () => {
    const template = { ...closedTemplate(), Description: 'Closed <portal> & café / initial CREATE' };
    const queries: URLSearchParams[] = [];
    const element = (key: string, value: string) => `<${key}>${value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</${key}>`;
    const members = (values: string[]) => values.map(v => `<member>${v}</member>`).join('');
    const response = (action: string, result?: string) => xml(200, `<${action}Response xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/">` +
      (result === undefined ? '' : `<${action}Result>${result}</${action}Result>`) +
      `<ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></${action}Response>`);
    const paramXml = `<Parameters>${members(Object.entries(parameters).map(([key, value]) =>
      element('ParameterKey', key) + element('ParameterValue', key === 'PortalOriginValue' ? '*****' : value) + '<UsePreviousValue>false</UsePreviousValue>'))}</Parameters>`;
    const tagsXml = `<Tags>${members([element('Key', tags[0].Key) + element('Value', installationId)])}</Tags>`;
    const changes = Object.entries(template.Resources).map(([id, row]) =>
      `<Type>Resource</Type><ResourceChange><Action>Add</Action>${element('LogicalResourceId', id)}${element('ResourceType', row.Type)}</ResourceChange>`);
    const stackXml = element('StackId', stackId) + element('StackName', stackName);
    let name = '';
    let creationTime = '';
    let executeToken = '';
    let executing = '';
    const { sdk, logger } = offlineSdk(async request => {
      expect(request.hostname).toBe(`cloudformation.${region}.amazonaws.com`);
      expect(request.headers.authorization).toBeUndefined();
      const query = new URLSearchParams(String(request.body));
      queries.push(query);
      const action = query.get('Action')!;
      expect(query.get('Version')).toBe('2010-05-15');
      if (action === 'DescribeStacks' && query.get('StackName') === stackName) {
        return nativeError(400, 'ValidationError', 'Stack with id OrgForgePortal does not exist');
      }
      if (action === 'CreateChangeSet') {
        expect(query.get('StackName')).toBe(stackName);
        expect(query.get('ChangeSetType')).toBe('CREATE');
        expect(query.get('RoleARN')).toBe(roleArn);
        expect(query.get('IncludeNestedStacks')).toBe('false');
        expect(query.get('Capabilities.member.1')).toBe('CAPABILITY_NAMED_IAM');
        expect(new URL(query.get('TemplateURL')!).searchParams.get('versionId')).toBe('v/1+opaque=&%?#');
        expect(Object.fromEntries(Array.from({ length: 7 }, (_, i) => [query.get(`Parameters.member.${i + 1}.ParameterKey`),
          query.get(`Parameters.member.${i + 1}.ParameterValue`)]))).toEqual(parameters);
        name = query.get('ChangeSetName')!;
        creationTime = new Date().toISOString();
        return response(action, element('Id', arnFor(name)) + element('StackId', stackId));
      }
      expect(query.get('StackName')).toBe(stackId);
      switch (action) {
        case 'DescribeChangeSet': {
          expect(query.get('ChangeSetName')).toBe(arnFor(name));
          const next = query.get('NextToken');
          expect(next).toBe(!executing && queries.filter(q => q.get('Action') === action).length === 2 ? 'next/+==' : null);
          return response(action, stackXml + element('ChangeSetName', name) + element('ChangeSetId', arnFor(name)) + '<Status>CREATE_COMPLETE</Status>' +
            element('ExecutionStatus', executing ? 'EXECUTE_COMPLETE' : 'AVAILABLE') + element('CreationTime', creationTime) +
            '<IncludeNestedStacks>false</IncludeNestedStacks><NotificationARNs/><Capabilities><member>CAPABILITY_NAMED_IAM</member></Capabilities>' +
            tagsXml + paramXml + `<Changes>${members(next ? changes.slice(2) : changes.slice(0, 2))}</Changes>` +
            (!next && !executing ? element('NextToken', 'next/+==') : ''));
        }
        case 'GetTemplate': {
          expect(query.get('TemplateStage')).toBe('Original');
          expect(query.get('ChangeSetName')).toBe(executing ? null : arnFor(name));
          const order = Object.fromEntries(Object.entries(template).reverse());
          const original = JSON.stringify(executing ? order : template).replace('café /', 'caf\\u00e9 \\/').replace('"Resources"', '"\\u0052esources"');
          return response(action, element('TemplateBody', original) + '<StagesAvailable><member>Original</member><member>Processed</member></StagesAvailable>');
        }
        case 'DescribeStacks':
          return response(action, `<Stacks>${members([stackXml + element('CreationTime', creationTime) +
            element('StackStatus', executing ? 'CREATE_COMPLETE' : 'REVIEW_IN_PROGRESS') +
            (executing ? element('RoleARN', roleArn) + element('ChangeSetId', arnFor(name)) + tagsXml + paramXml : '')])}</Stacks>`);
        case 'ExecuteChangeSet':
          expect(query.get('ChangeSetName')).toBe(arnFor(name));
          expect(query.get('DisableRollback')).toBe('true');
          executeToken = query.get('ClientRequestToken')!;
          executing = new Date().toISOString();
          return response(action);
        case 'DescribeStackEvents': {
          const createEvent = (status: string) => stackXml + element('LogicalResourceId', stackName) + element('PhysicalResourceId', stackId) +
            element('ResourceType', 'AWS::CloudFormation::Stack') + element('ResourceStatus', status) + element('Timestamp', executing) +
            element('ClientRequestToken', executeToken) + element('EventId', status);
          return response(action, `<StackEvents>${members(['CREATE_COMPLETE', 'CREATE_IN_PROGRESS'].map(createEvent))}</StackEvents>`);
        }
        default: throw new Error('unexpected Query action');
      }
    });
    const f = fixture({ template }, sdk);
    const result = await f.apply().catch((error: unknown) => error);
    expect(queries.map(query => query.get('Action'))).toEqual(['DescribeStacks', 'DescribeStacks', 'CreateChangeSet',
      'DescribeChangeSet', 'DescribeChangeSet', 'GetTemplate', 'DescribeStacks', 'ExecuteChangeSet', 'DescribeStacks',
      'DescribeChangeSet', 'GetTemplate', 'DescribeStackEvents']);
    expect(result).toEqual({ stackId, changeSetId: arnFor(name), checkpointReceipt: receipt(3) });
    expect(f.writes.map(w => w.kind)).toEqual(['begin-create', 'record-create', 'promote-create']);
    const begin = (f.writes[0] as Extract<Transition, { kind: 'begin-create' }>).intent;
    expect(queries[2].get('ClientToken')).toBe(begin.createClientToken);
    expect(executeToken).toBe(begin.executeClientRequestToken);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(origin);
  });

  it.each([403, 500])('privately dispatches a single CREATE after native absence (HTTP %i)', async (status) => {
    const seen: URLSearchParams[] = [];
    const { sdk, logger } = offlineSdk(async request => {
      expect(request.hostname).toBe(`cloudformation.${region}.amazonaws.com`);
      expect(request.headers.authorization).toBeUndefined();
      const params = new URLSearchParams(String(request.body));
      seen.push(params);
      const describe = params.get('Action') === 'DescribeStacks';
      return describe ? nativeError(400, 'ValidationError', 'Stack with id OrgForgePortal does not exist') :
        nativeError(status, status === 500 ? 'InternalFailure' : 'AccessDenied', `private native ${origin}`);
    });
    const f = fixture({}, sdk);
    await expect(f.apply()).rejects.toThrow(/^portal closed create: create-uncertain$/);
    expect(seen.map(query => query.get('Action'))).toEqual(['DescribeStacks', 'DescribeStacks', 'CreateChangeSet']);
    expect(seen[2].get('Parameters.member.7.ParameterValue')).toBe(origin);
    expect(seen[2].get('RoleARN')).toBe(roleArn);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(origin);
  });

  it.each([200, 500])('dispatches exact native Execute once (HTTP %i)', async (status) => {
    const seen: URLSearchParams[] = [];
    const { sdk, logger } = offlineSdk(async request => {
      expect(request.headers.authorization).toBeUndefined();
      seen.push(new URLSearchParams(String(request.body)));
      if (status === 500) return nativeError(status, 'InternalFailure', `private native ${origin}`);
      return xml(status, '<ExecuteChangeSetResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/">' +
        '<ResponseMetadata><RequestId>fixture</RequestId></ResponseMetadata></ExecuteChangeSetResponse>');
    });
    const f = fixture({ sendExecute: cmd => sdk.send(cmd, {}) });
    if (status === 200) await expect(f.apply()).resolves.toMatchObject({ stackId });
    else await expect(f.apply()).rejects.toThrow(/^portal closed create: execute-uncertain$/);
    expect(seen).toHaveLength(1);
    expect(Object.fromEntries(seen[0])).toMatchObject({ Action: 'ExecuteChangeSet', StackName: stackId, DisableRollback: 'true',
      ChangeSetName: (f.writes[1] as Extract<Transition, { kind: 'record-create' }>).changeSetId,
      ClientRequestToken: (f.writes[0] as Extract<Transition, { kind: 'begin-create' }>).intent.executeClientRequestToken });
    expect(f.calls.some(c => c instanceof DescribeStackEventsCommand)).toBe(status === 200);
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });
});
