import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, it, vi } from 'vitest';
import { organizationArtifactBucketName } from '../../lib/config/names.js';
import { executePortalClosedCreate } from '../../lib/portal/closed-create.js';
import { PortalHostingStack } from '../infra/hosting.js';

type Resource = { Type: string; Properties: Record<string, unknown>; DependsOn?: string[] };
type Resources = Record<string, Resource>;

function hostingTemplate(mode: 'closed' | 'active', bindDistribution: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'portal-closed-phase-'));
  try {
    mkdirSync(join(root, 'portal_api'));
    for (const file of ['index.html', 'index.cjs', ...[
      'main', 'authorizer', 'origin', 'authorization', 'inventory', 'models', 'cost', 'cost_reader',
    ].map(module => `portal_api/${module}.py`)]) writeFileSync(join(root, file), 'fixture');
    const app = new App({ outdir: join(root, 'assembly'), autoSynth: false, analyticsReporting: false, treeMetadata: false, stackTraces: false });
    const stack = new PortalHostingStack(app, 'RegionalClosed', { account, homeRegion, accessMode: mode, bindDistribution,
      staticAssetPath: root, lambdaAssetPath: root, authAssetPath: root });
    return Template.fromStack(stack).toJSON() as { Resources: Resources };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const installationId = 'org-forge:111111111111:o-fixture';
const account = '222222222222';
const homeRegion = 'us-west-2';
const approvedRevision = 'a'.repeat(40);
const bucket = organizationArtifactBucketName('example');
const pipelineExecutionId = '12345678-1234-1234-1234-123456789012';
const prefix = `org-forge/portal/published/v1/${installationId}/${pipelineExecutionId}/${approvedRevision}`;

async function expectGate(template: object, denial: 'approval' | 'checkpoint') {
    const bytes = Buffer.from(JSON.stringify(template, null, 2));
    const readCurrent = vi.fn(async () => { throw new Error('no journal supplied: prove only locally permitted template'); });
    const advance = vi.fn();
    const send = vi.fn(async () => { throw new Error('no sender should be invoked'); });
    await expect(executePortalClosedCreate({
      phase: 'regional-closed-create', firstInstallEvidenceId: 'b'.repeat(64), approvedRevision, pipelineExecutionId,
      target: { installationId, homeRegion, orgInfraAccountId: account, managementAccountId: '111111111111', organizationName: 'example',
        bucket, key: `org-forge/portal/ownership/v1/${installationId}.json` },
      journal: { readCurrent, advance }, scope: { accountId: account, region: homeRegion, sender: { send } },
      roleArn: `arn:aws:iam::${account}:role/ApprovedPortalRole`,
      input: { copyBuildFile: () => bytes, copyBindings: () => ({ installationId, homeRegion, orgInfraAccountId: account, revision: approvedRevision, mode: 'closed' }) },
      templateReceipt: { bucket, key: `${prefix}/templates/regional-closed.json`, versionId: 'version', contentLength: bytes.length,
        checksumSHA256: createHash('sha256').update(bytes).digest('base64') },
      parameters: { AuthLambdaAssetBucket: bucket, AuthLambdaAssetKey: `${prefix}/assets/auth.zip`, AuthLambdaAssetObjectVersion: 'auth-version',
        LambdaAssetBucket: bucket, LambdaAssetKey: `${prefix}/assets/python.zip`, LambdaAssetObjectVersion: 'python-version', PortalOriginValue: 'f'.repeat(64) },
      verifyCurrent: vi.fn(),
    })).rejects.toThrow(new Error(`portal closed create: ${denial}`));
    expect(readCurrent).toHaveBeenCalledTimes(denial === 'checkpoint' ? 1 : 0);
    expect(advance).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
}

it.each([
  { mode: 'closed', bindDistribution: false, denial: 'checkpoint' },
  { mode: 'closed', bindDistribution: true, denial: 'approval' },
  { mode: 'active', bindDistribution: true, denial: 'approval' },
] as const)('gates the actual hosting template $mode (bindDistribution=$bindDistribution)', async ({ mode, bindDistribution, denial }) => {
  await expectGate(hostingTemplate(mode, bindDistribution), denial);
});

const ofType = (r: Resources, type: string) => Object.entries(r).filter(([, row]) => row.Type === type);
const api = (r: Resources, type: string) => ofType(r, `AWS::ApiGateway::${type}`);
const props = (r: Resources, type: string) => api(r, type)[0][1].Properties;
const website = (r: Resources) => ofType(r, 'AWS::S3::Bucket')[0][1].Properties;
const policy = (r: Resources) => ofType(r, 'AWS::S3::BucketPolicy')[0][1].Properties;

it.each<[string, (r: Resources) => void]>([
  ['an extra API', r => { r.OtherApi = structuredClone(api(r, 'RestApi')[0][1]); }],
  ['a non-regional endpoint', r => { props(r, 'RestApi').EndpointConfiguration = { Types: ['EDGE'] }; }],
  ['an inline API definition', r => { props(r, 'RestApi').Body = { openapi: '3.0.1', paths: {} }; }],
  ['an imported API definition', r => { props(r, 'RestApi').BodyS3Location = { Bucket: 'other', Key: 'api.json' }; }],
  ['a method with no auth', r => { props(r, 'Method').AuthorizationType = 'NONE'; }],
  ['a wrong authorizer for the route', r => {
    const m = props(r, 'Method');
    m.AuthorizerId = { Ref: api(r, 'Authorizer').find(([id]) => id !== (m.AuthorizerId as { Ref: string }).Ref)![0] };
  }],
  ['a wrong authorizer handler', r => { props(r, 'Authorizer').AuthorizerUri = api(r, 'Authorizer')[1][1].Properties.AuthorizerUri; }],
  ['a cached authorizer', r => { props(r, 'Authorizer').AuthorizerResultTtlInSeconds = 300; }],
  ['a non-origin identity source', r => { props(r, 'Authorizer').IdentitySource = 'method.request.header.Authorization'; }],
  ['a missing method', r => { delete r[api(r, 'Method')[0][0]]; }],
  ['an alternate method', r => { r.OtherMethod = structuredClone(api(r, 'Method')[0][1]); r.OtherMethod.Properties.HttpMethod = 'ANY'; }],
  ['a foreign integration', r => {
    props(r, 'Method').Integration = { IntegrationHttpMethod: 'POST', Type: 'HTTP_PROXY', Uri: 'https://unapproved.example' };
  }],
  ['a different portal Lambda integration', r => { props(r, 'Method').Integration = api(r, 'Method')[1][1].Properties.Integration; }],
  ['an unapproved integration credential', r => { (props(r, 'Method').Integration as Resource['Properties']).Credentials = 'foreign-role'; }],
  ['a different route parent', r => { props(r, 'Resource').ParentId = { Ref: api(r, 'Resource')[0][0] }; }],
  ['a root outside the pinned API', r => { props(r, 'Method').ResourceId = { 'Fn::GetAtt': ['ForeignApi', 'RootResourceId'] }; }],
  ['a different stage deployment', r => { props(r, 'Stage').DeploymentId = { Ref: 'ForeignDeployment' }; }],
  ['an unverified canary deployment', r => { props(r, 'Stage').CanarySetting = { DeploymentId: 'foreign' }; }],
  ['an incomplete deployment dependency list', r => { api(r, 'Deployment')[0][1].DependsOn!.pop(); }],
  ['an alternate deployment stage', r => { props(r, 'Deployment').StageName = 'alternate'; }],
  ['an alternate Lambda URL', r => { r.AlternateIngress = { Type: 'AWS::Lambda::Url', Properties: {} }; }],
  ['an overbroad Lambda permission', r => { ofType(r, 'AWS::Lambda::Permission')[0][1].Properties.SourceArn = '*'; }],
  ...['BlockPublicAcls', 'BlockPublicPolicy', 'IgnorePublicAcls', 'RestrictPublicBuckets'].map((flag): [string, (r: Resources) => void] =>
    [`disabled ${flag}`, r => { (website(r).PublicAccessBlockConfiguration as Record<string, boolean>)[flag] = false; }]),
  ['an unenforced website owner', r => { website(r).OwnershipControls = { Rules: [{ ObjectOwnership: 'ObjectWriter' }] }; }],
  ['a public website ACL', r => { website(r).AccessControl = 'PublicRead'; }],
  ['an enabled S3 website endpoint', r => { website(r).WebsiteConfiguration = { IndexDocument: 'index.html' }; }],
  ['a policy pointing to another bucket', r => { policy(r).Bucket = { Ref: 'ForeignBucket' }; }],
  ['an extra public bucket policy statement', r => {
    (policy(r).PolicyDocument as { Statement: unknown[] }).Statement.push({ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: '*' });
  }],
  ['a TLS condition on the wrong transport', r => {
    const doc = policy(r).PolicyDocument as { Statement: { Condition: unknown }[] };
    doc.Statement[0].Condition = { Bool: { 'aws:SecureTransport': 'true' } };
  }],
])('rejects authentic CDK topology mutated with %s before journal/native I/O', async (_name, mutate) => {
  const template = structuredClone(originalClosed());
  mutate(template.Resources);
  await expectGate(template, 'approval');
});

let actualClosed: ReturnType<typeof hostingTemplate> | undefined;
const originalClosed = () => actualClosed ??= hostingTemplate('closed', false);

it.each([
  { handler: 'portal_api.main.lambda_handler', layers: ['arn:aws:lambda:us-west-2:222222222222:layer:unapproved-extension:1'] },
  { handler: 'portal_api.cost_reader.lambda_handler', layers: [{ Ref: 'ForeignLayerVersion' }] },
  { handler: 'index.sessionAuthorizer', layers: [] },
])('denies any Layers property on the synthesized $handler before journal/native I/O', async ({ handler, layers }) => {
  const template = structuredClone(originalClosed());
  const fn = ofType(template.Resources, 'AWS::Lambda::Function').find(([, row]) => row.Properties.Handler === handler);
  expect(fn).toBeDefined();
  expect(fn![1].Properties).not.toHaveProperty('Layers');
  fn![1].Properties.Layers = layers;
  await expectGate(template, 'approval');
});

it('accepts the actual private website if the optional TLS-only bucket policy is absent', async () => {
  const template = structuredClone(originalClosed());
  delete template.Resources[ofType(template.Resources, 'AWS::S3::BucketPolicy')[0][0]];
  await expectGate(template, 'checkpoint');
});
