import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal, TextDecoder } from 'node:util';
import {
  CloudFormationServiceException, CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStackEventsCommand,
  DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand,
  type CloudFormationClient, type CreateChangeSetInput, type DescribeChangeSetOutput, type Parameter, type Stack, type Tag,
} from '@aws-sdk/client-cloudformation';
import { z } from 'zod';
import { cloudFormationChangeSetName, cloudFormationStackPartition } from '../cloudtrail/ownership.js';
import { organizationArtifactBucketName } from '../config/names.js';
import { canonicalJson } from '../pipeline/readiness-template.js';
import { checkpointReceipt, checkpointTarget, createTransition, nextPin, sameTarget,
  type CheckpointEntry, type PortalCheckpointReceipt } from './checkpoint-record.js';
import type { PortalCheckpoint } from './checkpoint-store.js';
import type { VerifiedPortalDeployInput } from './deploy-input.js';
import type { PortalPublishedObjectReceipt } from './published-objects.js';
import { PORTAL_BASE_TEMPLATES, PORTAL_ZIP_PATHS, portalReleaseRevisionSchema } from './release.js';
import { PORTAL_STACK_INSTALLATION_TAG, PORTAL_STACK_TARGETS } from './stack-ownership.js';

const stackName = PORTAL_STACK_TARGETS.regional.stackName;
const templatePath = PORTAL_BASE_TEMPLATES.regionalClosed;
const phase = 'regional-closed-create';
const MAX_TEMPLATE_BYTES = 1024 * 1024;
const MAX_PAGES = 8;
const MAX_EVENTS = 2048;
const MAX_CHANGESET_POLLS = 60;
const MAX_STACK_POLLS = 180;
const POLL_MS = 5_000;
const CLOCK_SKEW_MS = 120_000;
const noEchoKey = 'PortalOriginValue';
const noEchoMask = '*****';
const capability = 'CAPABILITY_NAMED_IAM';
const hex = z.string().length(64).regex(/^[0-9a-f]{64}$/);
const objectVersion = z.string().min(1).max(1024).refine(id => id.toLowerCase() !== 'null' && !/[^\x21-\x7e]/.test(id));
const parametersSchema = z.strictObject({
  AuthLambdaAssetBucket: z.string().max(63), AuthLambdaAssetKey: z.string().max(1024), AuthLambdaAssetObjectVersion: objectVersion,
  LambdaAssetBucket: z.string().max(63), LambdaAssetKey: z.string().max(1024), LambdaAssetObjectVersion: objectVersion,
  PortalOriginValue: hex,
});
type Transition = Exclude<CheckpointEntry['event'], { kind: 'first-install' }>;
type Journal = {
  readCurrent(): Promise<PortalCheckpoint>;
  advance(expected: PortalCheckpointReceipt, event: Transition): Promise<PortalCheckpoint>;
};
type Begin = Extract<Transition, { kind: 'begin-create' }>;
type Sender = Pick<CloudFormationClient, 'send'>;
type ClosedRun = Readonly<{
  phase: typeof phase; firstInstallEvidenceId: string; approvedRevision: string; pipelineExecutionId: string; roleArn: string;
  target: Readonly<z.infer<typeof checkpointTarget>>; requestSha256: string;
}>;
const authorizationSchema = z.strictObject({
  phase: z.literal(phase), target: checkpointTarget, firstInstallEvidenceId: hex, approvedRevision: portalReleaseRevisionSchema,
  pipelineExecutionId: z.string().length(36).regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
  scope: z.strictObject({ accountId: z.string().length(12), region: z.string().max(32), sender: z.custom<Sender>() }),
  roleArn: z.string().max(576), journal: z.custom<Journal>(), input: z.custom<VerifiedPortalDeployInput>(),
  templateReceipt: z.strictObject({ bucket: z.string().max(63), key: z.string().max(1024), versionId: objectVersion,
    checksumSHA256: z.string().length(44), contentLength: z.number().int().positive().max(MAX_TEMPLATE_BYTES) }),
  parameters: parametersSchema,
  verifyCurrent: z.custom<(run: ClosedRun) => Promise<'verified' | 'denied'>>(),
});

/** This is the trusted host's approval, not an untrusted deploy request. The host must establish authoritative
 * genesis, durable exclusive journal history/writer/retention, exclusive native mutation and a bounded private
 * commercial-region sender, and verify this exact execution/revision/phase, role, retained input, genuine
 * publisher receipt and all parameter values (including the retained ZIP versions and server-only origin
 * value). verifyCurrent must independently revalidate the exact approved request; shapes do not establish trust. */
export type PortalClosedCreateAuthorization = Readonly<z.infer<typeof authorizationSchema> & {
  templateReceipt: PortalPublishedObjectReceipt;
}>;

type Denial = 'approval' | 'checkpoint' | 'native-absence' | 'create-uncertain' | 'change-set' |
  'review-stack' | 'execute-uncertain' | 'outcome';
class ClosedCreateDenied extends Error {
  constructor(reason: Denial) { super(`portal closed create: ${reason}`); }
}
function require(condition: unknown): asserts condition {
  if (!condition) throw new Error();
}
async function checked<T>(reason: Denial, operation: () => T | Promise<T>): Promise<T> {
  try { return await operation(); } catch { throw new ClosedCreateDenied(reason); }
}
const digest = (value: string | Uint8Array) => createHash('sha256').update(value);
const urlComponent = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
const object = (value: unknown): Record<string, unknown> => {
  require(typeof value === 'object' && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
};
function jsonTemplate(text: string, producer = false) {
  require(typeof text === 'string' && text.length <= MAX_TEMPLATE_BYTES && Buffer.byteLength(text) <= MAX_TEMPLATE_BYTES);
  const doc = object(JSON.parse(text));
  if (producer) {
    // Verified producer bytes must still be ordinary JSON.stringify output, ignoring whitespace.
    require(text.replace(/"(?:[^"\\]|\\[\s\S])*"|[\t\r\n ]+/g, token => token.startsWith('"') ? token : '') === JSON.stringify(doc));
  } else {
    // GetTemplate can re-encode strings or reorder properties. After JSON.parse validates the
    // syntax, a quoted token followed by ':' is necessarily a property key. Check decoded keys
    // per object, and retain exact numeric spelling to avoid accepting rounded/underflowed values.
    const keys: Set<string>[] = [];
    const tokens = /("(?:[^"\\]|\\[\s\S])*")([\t\r\n ]*:)?|[{}]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    for (const [token, string, colon] of text.matchAll(tokens)) {
      if (colon !== undefined) {
        const current = keys.at(-1)!;
        const key = JSON.parse(string) as string;
        require(!current.has(key));
        current.add(key);
      } else if (token === '{') keys.push(new Set());
      else if (token === '}') keys.pop();
      else if (string === undefined) require(Number.isFinite(Number(token)) && String(Number(token)) === token);
    }
  }
  return doc;
}

const handlers = new Map([
  ['portal_api.authorizer.origin_handler', 'python'], ['portal_api.main.lambda_handler', 'python'],
  ['index.sessionAuthorizer', 'auth'], ['index.authHandler', 'auth'], ['portal_api.cost_reader.lambda_handler', 'payer'],
]);
const closedSections = new Set(['AWSTemplateFormatVersion', 'Description', 'Metadata', 'Parameters', 'Resources', 'Outputs']);
const closedTypes = new Set([
  'AWS::ApiGateway::RestApi', 'AWS::ApiGateway::Resource', 'AWS::ApiGateway::Authorizer', 'AWS::ApiGateway::Method',
  'AWS::ApiGateway::Deployment', 'AWS::ApiGateway::Stage', 'AWS::Lambda::Function', 'AWS::Lambda::Permission',
  'AWS::S3::Bucket', 'AWS::S3::BucketPolicy', 'AWS::IAM::Role', 'AWS::DynamoDB::Table',
]);
const routes = [
  ['GET', '/', false], ['GET', '/auth', true], ['GET', '/auth/login', true], ['POST', '/auth/saml/acs', true],
  ['POST', '/auth/logout', true], ['GET', '/api', false], ['GET', '/api/accounts', false], ['GET', '/api/cost', false],
  ['GET', '/api/pipelines', false], ['GET', '/api/projects', false],
] as const;
const ref = (Ref: string) => ({ Ref });
const att = (id: string, attribute: string) => ({ 'Fn::GetAtt': [id, attribute] });
const join = (...parts: unknown[]) => ({ 'Fn::Join': ['', parts] });
const segment = (index: number, arn: unknown) => ({ 'Fn::Select': [index, { 'Fn::Split': [':', arn] }] });
type Resource = [id: string, row: Record<string, unknown>];
type ResourceGroups = Map<string, Resource[]>;
function one(groups: ResourceGroups, type: string): Resource {
  const rows = groups.get(type);
  require(rows?.length === 1);
  return rows[0];
}

// Authorize only the producer's explicit closed graph, without trusting CDK's generated logical IDs.
function checkClosedIngress(groups: ResourceGroups, functions: Map<string, string>, { region, accountId }: { region: string; accountId: string }) {
  const [apiId, api] = one(groups, 'AWS::ApiGateway::RestApi');
  require(equal(api.Properties, { EndpointConfiguration: { Types: ['REGIONAL'] }, Name: 'Api' }));
  const apiRef = ref(apiId);
  const root = att(apiId, 'RootResourceId');
  const [deploymentId, deployment] = one(groups, 'AWS::ApiGateway::Deployment');
  const [stageId, stage] = one(groups, 'AWS::ApiGateway::Stage');
  require(equal(deployment.Properties, { Description: 'Automatically created by the RestApi construct', RestApiId: apiRef }));
  require(equal(stage.Properties, { CacheClusterEnabled: false, DeploymentId: ref(deploymentId), RestApiId: apiRef,
    StageName: 'prod', TracingEnabled: false, MethodSettings: [
      { DataTraceEnabled: false, HttpMethod: '*', LoggingLevel: 'OFF', ResourcePath: '/*' },
      { DataTraceEnabled: false, HttpMethod: '*', ResourcePath: '/*', ThrottlingBurstLimit: 5000, ThrottlingRateLimit: 10000 },
    ] }));

  const resources = groups.get('AWS::ApiGateway::Resource') ?? [];
  const methods = groups.get('AWS::ApiGateway::Method') ?? [];
  const authorizers = groups.get('AWS::ApiGateway::Authorizer') ?? [];
  const permissions = groups.get('AWS::Lambda::Permission') ?? [];
  const routeParts = ['/auth', '/auth/login', '/auth/saml', '/auth/saml/acs', '/auth/logout', '/api',
    '/api/accounts', '/api/cost', '/api/pipelines', '/api/projects'];
  require(resources.length === routeParts.length && methods.length === routes.length && authorizers.length === 2 &&
    permissions.length === routes.length + 2);
  const pathRefs = new Map<string, unknown>([['/', root]]);
  for (const path of routeParts) {
    const slash = path.lastIndexOf('/');
    const parent = pathRefs.get(path.slice(0, slash) || '/');
    const found = resources.filter(([, row]) => equal(row.Properties,
      { ParentId: parent, PathPart: path.slice(slash + 1), RestApiId: apiRef }));
    require(found.length === 1);
    pathRefs.set(path, ref(found[0][0]));
  }
  const arnPrefix = ['arn:', ref('AWS::Partition'), `:execute-api:${region}:${accountId}:`, apiRef];
  const permission = (arn: unknown, ...source: unknown[]) => ({ Action: 'lambda:InvokeFunction', FunctionName: arn,
    Principal: 'apigateway.amazonaws.com', SourceArn: join(...arnPrefix, ...source) });
  const expectedPermissions = [];
  const authorizer = (handler: string) => {
    const arn = att(functions.get(handler)!, 'Arn');
    const uri = join('arn:', segment(1, arn), ':apigateway:', segment(3, arn),
      ':lambda:path/2015-03-31/functions/', arn, '/invocations');
    const matches = authorizers.filter(([, row]) => {
      const { Name, ...configuration } = object(row.Properties);
      return typeof Name === 'string' && Name.length > 0 && equal(configuration, { AuthorizerResultTtlInSeconds: 0,
        AuthorizerUri: uri, IdentitySource: 'method.request.header.X-Portal-Origin', RestApiId: apiRef, Type: 'REQUEST' });
    });
    require(matches.length === 1);
    const id = ref(matches[0][0]);
    return { id, permission: permission(arn, '/authorizers/', id) };
  };
  const origin = authorizer('portal_api.authorizer.origin_handler');
  const session = authorizer('index.sessionAuthorizer');
  expectedPermissions.push(origin.permission, session.permission);
  for (const [method, path, auth] of routes) {
    const arn = att(functions.get(auth ? 'index.authHandler' : 'portal_api.main.lambda_handler')!, 'Arn');
    const integration = { IntegrationHttpMethod: 'POST', Type: 'AWS_PROXY',
      Uri: join('arn:', ref('AWS::Partition'), `:apigateway:${region}:lambda:path/2015-03-31/functions/`, arn, '/invocations') };
    require(methods.filter(([, row]) => equal(row.Properties, { AuthorizationType: 'CUSTOM', AuthorizerId: auth ? origin.id : session.id,
      HttpMethod: method, Integration: integration, ResourceId: pathRefs.get(path), RestApiId: apiRef })).length === 1);
    expectedPermissions.push(permission(arn, '/', ref(stageId), `/${method}${path}`));
  }
  for (const expected of expectedPermissions) require(permissions.filter(([, row]) => equal(row.Properties, expected)).length === 1);
  require(Array.isArray(deployment.DependsOn) && equal([...deployment.DependsOn].sort(), [...methods, ...resources].map(([id]) => id).sort()));
}

function checkPrivateWebsite(groups: ResourceGroups) {
  const [id, website] = one(groups, 'AWS::S3::Bucket');
  const p = object(website.Properties);
  require(equal(p.PublicAccessBlockConfiguration, { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true,
    RestrictPublicBuckets: true }) && equal(p.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] }) &&
    p.AccessControl === undefined && p.WebsiteConfiguration === undefined);
  const policies = groups.get('AWS::S3::BucketPolicy') ?? [];
  require(policies.length <= 1);
  if (policies.length) {
    const arn = att(id, 'Arn');
    require(equal(policies[0][1].Properties, { Bucket: ref(id), PolicyDocument: { Version: '2012-10-17', Statement: [{ Action: 's3:*',
      Condition: { Bool: { 'aws:SecureTransport': 'false' } }, Effect: 'Deny', Principal: { AWS: '*' }, Resource: [arn, join(arn, '/*')],
    }] } }));
  }
}

function closedResources(template: Record<string, unknown>, paramNames: string[], secret: string, scope: { region: string; accountId: string }) {
  require(Object.keys(template).every(key => closedSections.has(key)));
  const declarations = object(template.Parameters);
  require(Object.keys(declarations).length === paramNames.length);
  for (const key of paramNames) {
    require(Object.hasOwn(declarations, key));
    const p = object(declarations[key]);
    require(p.Type === 'String' && !Object.hasOwn(p, 'Default') &&
      (key === noEchoKey ? p.NoEcho === true && p.AllowedPattern === '^[0-9a-f]{64}$' : p.NoEcho === undefined));
  }
  const expected = new Map<string, string>();
  const found = new Map<string, string>();
  const groups: ResourceGroups = new Map();
  for (const [id, row] of Object.entries(object(template.Resources))) {
    const r = object(row);
    require(/^[A-Za-z][A-Za-z0-9]{0,254}$/.test(id) && typeof r.Type === 'string' &&
      closedTypes.has(r.Type) && r.Condition === undefined);
    expected.set(id, r.Type);
    const group = groups.get(r.Type) ?? [];
    group.push([id, r]);
    groups.set(r.Type, group);
    if (r.Type !== 'AWS::Lambda::Function') continue;
    const p = object(r.Properties);
    // Layers can supply executable extensions outside the approved ZIP, even with the expected handler.
    require(!Object.hasOwn(p, 'Layers'));
    require(typeof p.Handler === 'string' && !found.has(p.Handler));
    const handler = handlers.get(p.Handler);
    require(handler !== undefined);
    found.set(p.Handler, id);
    const asset = handler === 'auth' ? 'AuthLambdaAsset' : 'LambdaAsset';
    require(p.Runtime === (handler === 'auth' ? 'nodejs22.x' : 'python3.14') && equal(p.Code,
      { S3Bucket: { Ref: `${asset}Bucket` }, S3Key: { Ref: `${asset}Key` }, S3ObjectVersion: { Ref: `${asset}ObjectVersion` } }));
    if (handler === 'payer') require(p.Environment === undefined && p.FunctionName === 'OrgForgePortalPayerReader');
    else require(equal(p.Environment, { Variables: { PORTAL_ACCESS_MODE: 'closed', PORTAL_ORIGIN_VALUE: { Ref: noEchoKey } } }));
  }
  require(found.size === handlers.size && expected.size <= 500);
  checkClosedIngress(groups, found, scope);
  checkPrivateWebsite(groups);
  // The only references to the NoEcho parameter must be the four validated Lambda environments.
  // This excludes use in IDs, metadata and outputs, where NoEcho does not guarantee masking.
  const rendered = JSON.stringify(template);
  require(rendered.split(noEchoKey).length - 1 === handlers.size && !rendered.includes(secret) && !rendered.includes('Fn::Transform'));
  return expected;
}

function prepare(approved: unknown) {
  const a = authorizationSchema.parse(approved);
  const { orgInfraAccountId: accountId, homeRegion: region, installationId, organizationName } = a.target;
  const bucket = organizationArtifactBucketName(organizationName);
  const prefix = `org-forge/portal/published/v1/${installationId}/${a.pipelineExecutionId}/${a.approvedRevision}`;
  const scope = { accountId, region, stackName, partition: 'aws' } as const;
  require(a.target.bucket === bucket && a.target.key === `org-forge/portal/ownership/v1/${installationId}.json` &&
    a.scope.accountId === accountId && a.scope.region === region && typeof a.scope.sender?.send === 'function' &&
    typeof a.journal?.readCurrent === 'function' && typeof a.journal?.advance === 'function' && typeof a.verifyCurrent === 'function');
  const rolePrefix = `arn:aws:iam::${accountId}:role/`;
  require(a.roleArn.startsWith(rolePrefix) && a.roleArn.slice(rolePrefix.length).split('/').every(part =>
    part.length > 0 && part.length <= 512 && !/[^A-Za-z0-9_+=,.@-]/.test(part) && part !== '.' && part !== '..') &&
    a.roleArn.split('/').at(-1)!.length <= 64);
  const { templateReceipt: pub, parameters: params } = a;
  require(pub.bucket === bucket && pub.key === `${prefix}/${templatePath}` && params.AuthLambdaAssetBucket === bucket &&
    params.LambdaAssetBucket === bucket && params.AuthLambdaAssetKey === `${prefix}/${PORTAL_ZIP_PATHS.auth}` &&
    params.LambdaAssetKey === `${prefix}/${PORTAL_ZIP_PATHS.python}`);
  const binding = a.input.copyBindings();
  require(binding.mode === 'closed' && binding.installationId === installationId && binding.orgInfraAccountId === accountId &&
    binding.homeRegion === region && binding.revision === a.approvedRevision);
  const bytes = a.input.copyBuildFile(templatePath);
  require(bytes instanceof Uint8Array && bytes.byteLength === pub.contentLength);
  const body = Buffer.from(bytes);
  const hash = digest(body).digest();
  require(hash.toString('base64') === pub.checksumSHA256);
  const template = jsonTemplate(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body), true);
  const resources = closedResources(template, Object.keys(params), params.PortalOriginValue, scope);
  const url = `https://${bucket}.s3.${region}.amazonaws.com/${pub.key.split('/').map(urlComponent).join('/')}?versionId=${urlComponent(pub.versionId)}`;
  require(url.length <= 5120);

  const run = { phase, target: Object.freeze(a.target), firstInstallEvidenceId: a.firstInstallEvidenceId,
    pipelineExecutionId: a.pipelineExecutionId, approvedRevision: a.approvedRevision, roleArn: a.roleArn } as const;
  const templateSha256 = hash.toString('hex');
  const createOptions = { StackName: stackName, ChangeSetType: 'CREATE' as const, IncludeNestedStacks: false,
    Capabilities: [capability] as [typeof capability], RoleARN: a.roleArn, Tags: [{ Key: PORTAL_STACK_INSTALLATION_TAG, Value: installationId }],
    TemplateURL: url, Parameters: Object.entries(params).map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue })) };
  const executeOptions = { DisableRollback: true } as const;
  const identity = { ...run, slot: 'regional', templatePath, templateSha256, createOptions, executeOptions };
  // Parsed parameter keys follow the fixed schema order; canonicalJson sorts object members but keeps array order.
  // Neither a derived value nor a service-assigned ARN is part of the seed.
  const derive = (purpose: 'create' | 'create-token' | 'execute') => `org-forge-portal-${purpose}-${digest(canonicalJson({
    domain: 'org-forge/portal/native-create/identity/v2', purpose, identity,
  })).digest('hex')}`;
  const ChangeSetName = derive('create');
  const ClientToken = derive('create-token');
  const create: CreateChangeSetInput = { ...createOptions, ChangeSetName, ClientToken };
  const execution = { ...executeOptions, ClientRequestToken: derive('execute') } as const;
  const requestSha256 = digest(canonicalJson({ domain: 'org-forge/portal/native-create/request/v2', ...run, templateSha256, create, execution })).digest('hex');
  const intent = createTransition.parse({ kind: 'begin-create', slot: 'regional', intent: { approvedRevision: a.approvedRevision,
    templateSha256, requestSha256, changeSetName: ChangeSetName, createClientToken: ClientToken,
    executeClientRequestToken: execution.ClientRequestToken } }) as Begin;
  return { a, run: Object.freeze({ ...run, requestSha256 }), template, resources, scope, create, execution, intent };
}
type Prepared = ReturnType<typeof prepare>;

// Fresh command stacks (even on cached Smithy clients). No native SDK payload/diagnostics logger;
// no second transport dispatch even if retry middleware re-enters. A trusted wrapper must preserve both.
function guarded<C extends CreateChangeSetCommand | ExecuteChangeSetCommand | DescribeChangeSetCommand | DescribeStackEventsCommand |
  DescribeStacksCommand | GetTemplateCommand>(command: C): C {
  let dispatched = false;
  // Middleware is independent of command input/output; the union's overloaded add methods are not callable directly.
  const stack = command.middlewareStack as DescribeStacksCommand['middlewareStack'];
  stack.add((next, context) => { context.logger = undefined; return next; },
    { step: 'initialize', name: 'loggerMiddleware', override: true });
  stack.add(next => async args => {
    require(!dispatched);
    dispatched = true;
    return next(args);
  }, { step: 'deserialize', priority: 'low', name: 'portalClosedCreateSingleDispatch' });
  return command;
}
type Response = { $metadata?: { httpStatusCode?: number; attempts?: number; totalRetryDelay?: number } };
function statusIs(response: Response | undefined, code: number) {
  const m = response?.$metadata;
  return m?.httpStatusCode === code && m.attempts === 1 && (m.totalRetryDelay === undefined || m.totalRetryDelay === 0);
}

async function checkApproval(p: Prepared) {
  await checked('approval', async () => require(await p.a.verifyCurrent(p.run) === 'verified'));
}
function checkpoint(p: Prepared, c: PortalCheckpoint) {
  require(c?.record?.version === 1 && c.record.firstInstallEvidenceId === p.run.firstInstallEvidenceId &&
    sameTarget(checkpointTarget.parse(c.record.target), p.run.target));
  checkpointReceipt.parse(c.receipt);
  require(equal(Object.keys(c.record.stacks).sort(), Object.keys(PORTAL_STACK_TARGETS).sort()));
  return structuredClone(c);
}
async function readCheckpoint(p: Prepared) {
  return checked('checkpoint', async () => checkpoint(p, await p.a.journal.readCurrent()));
}
async function append(p: Prepared, prior: PortalCheckpoint, event: Transition) {
  return checked('checkpoint', async () => {
    const pin = nextPin(p.run.target, prior.record.stacks.regional, event);
    require(pin);
    const expected = { ...prior.record, stacks: { ...prior.record.stacks, regional: pin } };
    const written = checkpoint(p, await p.a.journal.advance(prior.receipt, event));
    require(equal(written.record, expected) && written.receipt.versionId !== prior.receipt.versionId &&
      written.receipt.eTag !== prior.receipt.eTag);
    require(equal(await readCheckpoint(p), written));
    return written;
  });
}

async function requireAbsence(sender: Sender) {
  try {
    await sender.send(guarded(new DescribeStacksCommand({ StackName: stackName })), {});
  } catch (error) {
    // No dedicated not-found model. No other error or empty success lists establish absence.
    require(error instanceof CloudFormationServiceException && statusIs(error, 400) && error.name === 'ValidationError' &&
      error.message === `Stack with id ${stackName} does not exist`);
    return;
  }
  throw new Error();
}

const pause = () => new Promise<void>(resolve => setTimeout(resolve, POLL_MS));
async function poll<T>(limit: number, read: () => Promise<T | undefined>) {
  for (let i = 0; i < limit; i++) {
    const ready = await read();
    if (ready !== undefined) return ready;
    if (i + 1 < limit) await pause();
  }
  throw new Error();
}
function nativeTime(date: unknown, since: number, now = Date.now()) {
  require(date instanceof Date);
  const ms = date.getTime();
  require(Number.isFinite(ms) && ms >= since - CLOCK_SKEW_MS && ms <= now + CLOCK_SKEW_MS);
  return ms;
}
function freshCreateTime(date: unknown, started: number, acknowledged: number) {
  return nativeTime(date, started, acknowledged);
}
function nextPage(token: string | undefined, used: Set<string>): string | undefined {
  if (token === undefined) return;
  require(typeof token === 'string' && token.length >= 1 && token.length <= 1024 && !/[^\x21-\x7e]/.test(token) && !used.has(token));
  used.add(token);
  return token;
}
function matchParameters(p: Prepared, rows: Parameter[] | undefined) {
  const values = p.a.parameters;
  require(Array.isArray(rows) && rows.length === Object.keys(values).length);
  const seen = new Set<string>();
  for (const row of rows) {
    const key = row?.ParameterKey;
    require(typeof key === 'string' && Object.hasOwn(values, key) && !seen.has(key) && row.ResolvedValue === undefined &&
      (row.UsePreviousValue === undefined || row.UsePreviousValue === false));
    require(row.ParameterValue === values[key as keyof typeof values] || (key === noEchoKey && row.ParameterValue === noEchoMask));
    seen.add(key);
  }
}
function matchTags(p: Prepared, rows: Tag[] | undefined) {
  require(Array.isArray(rows) && rows.length === 1 && rows[0]?.Key === PORTAL_STACK_INSTALLATION_TAG &&
    rows[0].Value === p.run.target.installationId);
}
function standardConfiguration(r: Pick<DescribeChangeSetOutput, 'NotificationARNs' | 'DeploymentConfig' | 'RollbackConfiguration'>) {
  require((r.NotificationARNs === undefined || equal(r.NotificationARNs, [])) &&
    (r.DeploymentConfig === undefined || equal(r.DeploymentConfig, { Mode: 'STANDARD' })));
  const rollback = r.RollbackConfiguration;
  if (rollback !== undefined) {
    require(rollback && (rollback.MonitoringTimeInMinutes === undefined || rollback.MonitoringTimeInMinutes === 0) &&
      (rollback.RollbackTriggers === undefined || equal(rollback.RollbackTriggers, [])));
  }
}
type NativeIds = Readonly<{ StackName: string; ChangeSetName: string }>;
async function readChangeSet(p: Prepared, ids: NativeIds, NextToken?: string) {
  const r = await p.a.scope.sender.send(guarded(new DescribeChangeSetCommand({ ...ids,
    ...(NextToken !== undefined ? { NextToken } : {}) })), {});
  require(statusIs(r, 200) && r.StackId === ids.StackName && r.StackName === stackName && r.ChangeSetId === ids.ChangeSetName &&
    r.ChangeSetName === p.intent.intent.changeSetName && (r.IncludeNestedStacks === undefined || r.IncludeNestedStacks === false) &&
    r.ParentChangeSetId === undefined && r.RootChangeSetId === undefined && (r.ImportExistingResources === undefined || r.ImportExistingResources === false) &&
    r.OnStackFailure === undefined && r.DeploymentMode === undefined && r.StackDriftStatus === undefined);
  standardConfiguration(r);
  return r;
}
function changeConfiguration(p: Prepared, page: DescribeChangeSetOutput) {
  matchTags(p, page.Tags);
  matchParameters(p, page.Parameters);
  require(equal(page.Capabilities, [capability]));
}
async function readyChangeSet(p: Prepared, ids: NativeIds, started: number, acknowledged: number) {
  let page = await poll(MAX_CHANGESET_POLLS, async () => {
    const r = await readChangeSet(p, ids);
    freshCreateTime(r.CreationTime, started, acknowledged);
    if (r.Status === 'CREATE_PENDING' || r.Status === 'CREATE_IN_PROGRESS') {
      require(r.ExecutionStatus === 'UNAVAILABLE' && r.NextToken === undefined);
      return;
    }
    return r;
  });
  const created = freshCreateTime(page.CreationTime, started, acknowledged);
  const remaining = new Map(p.resources);
  const tokens = new Set<string>();
  for (let i = 0; i < MAX_PAGES; i++) {
    require(page.Status === 'CREATE_COMPLETE' && page.ExecutionStatus === 'AVAILABLE' &&
      freshCreateTime(page.CreationTime, started, acknowledged) === created);
    changeConfiguration(p, page);
    require(Array.isArray(page.Changes) && page.Changes.length > 0 && page.Changes.length <= remaining.size);
    for (const change of page.Changes) {
      const r = change?.ResourceChange;
      const id = r?.LogicalResourceId;
      require(change?.Type === 'Resource' && r?.Action === 'Add' && typeof id === 'string' && remaining.has(id) &&
        remaining.get(id) === r.ResourceType && r.ChangeSetId === undefined && r.PhysicalResourceId === undefined &&
        (r.Replacement === undefined || r.Replacement === 'False') && r.PolicyAction === undefined);
      remaining.delete(id);
    }
    const token = nextPage(page.NextToken, tokens);
    if (!token) { require(remaining.size === 0); return created; }
    require(i + 1 < MAX_PAGES && remaining.size > 0);
    page = await readChangeSet(p, ids, token);
  }
  throw new Error();
}

async function originalTemplate(p: Prepared, ids: NativeIds, changeSet: boolean) {
  const r = await p.a.scope.sender.send(guarded(new GetTemplateCommand({ StackName: ids.StackName, TemplateStage: 'Original',
    ...(changeSet ? { ChangeSetName: ids.ChangeSetName } : {}) })), {});
  require(statusIs(r, 200) && typeof r.TemplateBody === 'string' && equal(jsonTemplate(r.TemplateBody), p.template));
}
async function readExactStack(p: Prepared, ids: NativeIds): Promise<Stack> {
  const r = await p.a.scope.sender.send(guarded(new DescribeStacksCommand({ StackName: ids.StackName })), {});
  require(statusIs(r, 200) && r.NextToken === undefined && Array.isArray(r.Stacks) && r.Stacks.length === 1);
  const s = r.Stacks[0];
  require(s?.StackId === ids.StackName && s.StackName === stackName && (s.ChangeSetId === undefined || s.ChangeSetId === ids.ChangeSetName) &&
    s.ParentId === undefined && s.RootId === undefined && s.DeletionTime === undefined && s.LastUpdatedTime === undefined &&
    (s.RoleARN === undefined || s.RoleARN === p.run.roleArn));
  standardConfiguration(s);
  return s;
}

async function requireCreateEvents(p: Prepared, ids: NativeIds, created: number, executing: number) {
  const seen = new Set<string>();
  const tokens = new Set<string>();
  let start: number | undefined;
  let end: number | undefined;
  let review = false;
  for (let i = 0, token: string | undefined; i < MAX_PAGES; i++) {
    const r = await p.a.scope.sender.send(guarded(new DescribeStackEventsCommand({ StackName: ids.StackName,
      ...(token !== undefined ? { NextToken: token } : {}) })), {});
    require(statusIs(r, 200) && Array.isArray(r.StackEvents) && r.StackEvents.length > 0 && r.StackEvents.length + seen.size <= MAX_EVENTS);
    for (const e of r.StackEvents) {
      require(e?.StackId === ids.StackName && e.StackName === stackName && typeof e.EventId === 'string' && e.EventId.length > 0 &&
        !seen.has(e.EventId));
      seen.add(e.EventId);
      const root = e.ResourceType === 'AWS::CloudFormation::Stack' || e.PhysicalResourceId === ids.StackName;
      if (!root) {
        require(typeof e.LogicalResourceId === 'string' && p.resources.has(e.LogicalResourceId) &&
          e.ResourceType === p.resources.get(e.LogicalResourceId) && e.ClientRequestToken === p.execution.ClientRequestToken &&
          (e.ResourceStatus === 'CREATE_IN_PROGRESS' || e.ResourceStatus === 'CREATE_COMPLETE'));
        nativeTime(e.Timestamp, Math.max(created, executing));
        continue;
      }
      require(e.ResourceType === 'AWS::CloudFormation::Stack' && e.LogicalResourceId === stackName && e.PhysicalResourceId === ids.StackName);
      // Some event histories may include the review placeholder; it is never CREATE proof.
      if ((e.ResourceStatus as string | undefined) === 'REVIEW_IN_PROGRESS') {
        require(!review && (e.ClientRequestToken === undefined || e.ClientRequestToken === p.intent.intent.createClientToken));
        nativeTime(e.Timestamp, created, executing);
        review = true;
        continue;
      }
      require(e.ClientRequestToken === p.execution.ClientRequestToken);
      const time = nativeTime(e.Timestamp, Math.max(created, executing));
      if (e.ResourceStatus === 'CREATE_IN_PROGRESS') { require(start === undefined); start = time; }
      else { require(e.ResourceStatus === 'CREATE_COMPLETE' && end === undefined); end = time; }
    }
    token = nextPage(r.NextToken, tokens);
    if (!token) { require(start !== undefined && end !== undefined && start <= end); return; }
  }
  throw new Error();
}

/** Only original regional CREATE. No genesis, update, adoption, replay, cleanup or phase advancement.
 * Any denied or uncertain outcome requires separate operator reconciliation; never reinvoke to recover. */
export async function executePortalClosedCreate(approved: unknown): Promise<Readonly<{
  stackId: string; changeSetId: string; checkpointReceipt: PortalCheckpointReceipt;
}>> {
  const p = await checked('approval', () => prepare(approved));
  const sender = p.a.scope.sender;
  const current = await readCheckpoint(p);
  await checked('checkpoint', () => require(equal(current.record.stacks.regional, { state: 'unrecorded' })));
  await checked('native-absence', () => requireAbsence(sender));
  await checkApproval(p);
  const pending = await append(p, current, p.intent);
  await checked('native-absence', () => requireAbsence(sender));
  await checkApproval(p);
  await checked('checkpoint', async () => require(equal(await readCheckpoint(p), pending)));

  const started = Date.now();
  const ids = await checked('create-uncertain', async () => {
    const r = await sender.send(guarded(new CreateChangeSetCommand(structuredClone(p.create))), {});
    require(statusIs(r, 200) && typeof r.StackId === 'string' && typeof r.Id === 'string' &&
      cloudFormationStackPartition(r.StackId, p.scope) === p.scope.partition &&
      cloudFormationChangeSetName(r.Id, p.scope) === p.intent.intent.changeSetName);
    return { StackName: r.StackId, ChangeSetName: r.Id };
  });
  const acknowledged = Date.now();
  const identified = { slot: 'regional', stackId: ids.StackName, changeSetId: ids.ChangeSetName } as const;
  const recorded = await append(p, pending, { kind: 'record-create', ...identified });
  const changeCreated = await checked('change-set', async () => {
    const created = await readyChangeSet(p, ids, started, acknowledged);
    await originalTemplate(p, ids, true);
    return created;
  });
  const stackCreated = await checked('review-stack', async () => {
    const review = await readExactStack(p, ids);
    require(review.StackStatus === 'REVIEW_IN_PROGRESS');
    if (review.Tags !== undefined && !equal(review.Tags, [])) matchTags(p, review.Tags);
    if (review.Parameters !== undefined && !equal(review.Parameters, [])) matchParameters(p, review.Parameters);
    return freshCreateTime(review.CreationTime, started, acknowledged);
  });
  await checkApproval(p);
  await checked('checkpoint', async () => require(equal(await readCheckpoint(p), recorded)));

  const executing = Date.now();
  await checked('execute-uncertain', async () => {
    const r = await sender.send(guarded(new ExecuteChangeSetCommand({ ...ids, ...p.execution })), {});
    require(statusIs(r, 200));
  });
  await checked('outcome', async () => {
    await poll(MAX_STACK_POLLS, async () => {
      const s = await readExactStack(p, ids);
      require(freshCreateTime(s.CreationTime, started, acknowledged) === stackCreated);
      if (s.StackStatus === 'REVIEW_IN_PROGRESS' || s.StackStatus === 'CREATE_IN_PROGRESS') return;
      require(s.StackStatus === 'CREATE_COMPLETE' && s.RoleARN === p.run.roleArn);
      matchTags(p, s.Tags);
      matchParameters(p, s.Parameters);
      return s;
    });
    const c = await readChangeSet(p, ids);
    require(c.Status === 'CREATE_COMPLETE' && c.ExecutionStatus === 'EXECUTE_COMPLETE' &&
      freshCreateTime(c.CreationTime, started, acknowledged) === changeCreated);
    changeConfiguration(p, c);
    await originalTemplate(p, ids, false);
    await requireCreateEvents(p, ids, changeCreated, executing);
  });
  await checkApproval(p);
  const owned = await append(p, recorded, { kind: 'promote-create', ...identified });
  return Object.freeze({ stackId: ids.StackName, changeSetId: ids.ChangeSetName, checkpointReceipt: Object.freeze(owned.receipt) });
}
