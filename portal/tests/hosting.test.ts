import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App, Duration } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { afterEach, expect, it, vi } from 'vitest';
import { assertPortalLambdaEnvironment } from '../../lib/portal/lambda-environment.js';
import {
  PortalHostingStack,
  type PortalHostingStackInputs,
} from '../infra/hosting.js';

const account = '111122223333';
const homeRegion = 'us-west-2';
const identityCenterRegion = 'eu-west-1';
const distributionArn = {
  'Fn::Join': [
    '',
    [
      `arn:aws:cloudfront::${account}:distribution/`,
      { Ref: 'PortalDistributionId' },
    ],
  ],
};
const fixtures: string[] = [];

function hosting(
  options: Partial<PortalHostingStackInputs> = {},
  contamination?: string,
) {
  const fixture = mkdtempSync(join(tmpdir(), 'portal-hosting-'));
  fixtures.push(fixture);
  const staticAssetPath = join(fixture, 'web');
  const lambdaAssetPath = join(fixture, 'api');
  const authAssetPath = join(fixture, 'auth');
  mkdirSync(staticAssetPath);
  mkdirSync(join(lambdaAssetPath, 'portal_api'), { recursive: true });
  mkdirSync(authAssetPath);
  writeFileSync(
    join(authAssetPath, 'index.cjs'),
    '// fake prebuilt auth asset\n',
  );
  writeFileSync(join(staticAssetPath, 'index.html'), 'Unavailable');
  if (contamination) writeFileSync(join(staticAssetPath, contamination), '{}');
  writeFileSync(join(lambdaAssetPath, 'run.sh'), '#!/bin/sh\n');
  chmodSync(join(lambdaAssetPath, 'run.sh'), 0o755);
  for (const module of [
    'main',
    'authorizer',
    'origin',
    'authorization',
    'models',
    'inventory',
    'cost',
    'cost_reader',
  ]) {
    writeFileSync(
      join(lambdaAssetPath, 'portal_api', `${module}.py`),
      '# fake local asset\n',
    );
  }
  const stack = new PortalHostingStack(new App(), 'Regional', {
    account,
    homeRegion,
    staticAssetPath,
    lambdaAssetPath,
    authAssetPath,
    accessMode: 'closed',
    ...options,
  });
  expect(stack.region).toBe(homeRegion);
  expect(stack.stackName).toBe('OrgForgePortal');
  return Template.fromStack(stack);
}

afterEach(() => {
  for (const fixture of fixtures.splice(0))
    rmSync(fixture, { recursive: true, force: true });
});

it('preflights every Lambda in the exact active template against verified names and parameter values', () => {
  const active = hosting({ accessMode: 'active', bindDistribution: true });
  const [table] = Object.keys(active.findResources('AWS::DynamoDB::Table'));
  const t = active.toJSON();
  const parameters = {
    PortalOriginValue: 'a'.repeat(64),
    PortalDefaultHost: 'dfixture.cloudfront.net',
    PortalSamlAcsUrl: 'https://dfixture.cloudfront.net/auth/saml/acs',
    PortalSamlIssuer: 'https://idp.example.com/entity',
    PortalSamlEntryPoint: 'https://idp.example.com/login',
    PortalSamlSigningCertificates: 'A'.repeat(1400),
    PortalSamlSubjectAttribute: 'userName',
    PortalIdentityCenterRegion: identityCenterRegion,
    PortalIdentityStoreId: 'd-1234567890',
    PortalSsoInstanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456',
    PortalOrgAdminsGroupId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    PortalOrganizationAdminArn:
      'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456',
    PortalBindingBucket: 'portal-fixture-private-bucket',
    PortalBindingKey: 'portal/installations/fixture/inventory.json',
    PortalBindingObjectVersion: 'fixture-version',
    PortalOrganizationsReaderRoleArn:
      'arn:aws:iam::111111111111:role/OrgForgePortalOrganizationsReader',
    PortalBillingMetricsReaderRoleArn:
      'arn:aws:iam::111111111111:role/OrgForgePortalBillingMetricsReader',
  };
  const input = {
    parameters,
    resourceRefs: {
      [table]: 'OrgForgePortal-PortalAuthState-example',
      PortalPayerReaderVersion: `arn:aws:lambda:${homeRegion}:${account}:function:OrgForgePortalPayerReader:17`,
    },
    lambdaVersionScope: { accountId: account, region: homeRegion },
  };
  expect(Object.keys(assertPortalLambdaEnvironment(t, input)).sort()).toEqual(
    Object.keys(active.findResources('AWS::Lambda::Function')).sort(),
  );
  expect(() =>
    assertPortalLambdaEnvironment(t, {
      ...input,
      parameters: {
        ...parameters,
        PortalSamlSigningCertificates: `${'A'.repeat(1440)},${'B'.repeat(1440)}`,
        PortalSamlEntryPoint: `https://idp.example.com/${'x'.repeat(460)}`,
      },
    }),
  ).toThrow(/exceeds 4096 bytes: PortalAuthRouterHandler\w+ \(\d+ bytes\)$/);
});

it('starts with a private REST bucket and no publication, edge, domain, Cognito, or Identity Center resources', () => {
  const template = hosting();
  const [bucket] = Object.keys(template.findResources('AWS::S3::Bucket'));
  template.resourceCountIs('AWS::S3::Bucket', 1);
  template.hasResourceProperties('AWS::S3::Bucket', {
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
    OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
  });
  template.hasOutput('BucketName', { Value: { Ref: bucket } });
  template.hasOutput('BucketRegionalDomain', {
    Value: { 'Fn::GetAtt': [bucket, 'RegionalDomainName'] },
  });
  template.hasOutput('ApiOriginPath', { Value: '/prod' });
  const [api] = Object.keys(template.findResources('AWS::ApiGateway::RestApi'));
  template.hasOutput('RestApiId', { Value: { Ref: api } });
  expect(template.toJSON().Outputs).toHaveProperty('ApiOriginDomain');
  expect(template.toJSON().Parameters).not.toHaveProperty(
    'PortalDistributionId',
  );
  expect(template.toJSON().Parameters).not.toHaveProperty('PortalDefaultHost');
  const [policy] = Object.values(
    template.findResources('AWS::S3::BucketPolicy'),
  );
  expect(
    policy.Properties.PolicyDocument.Statement.every(
      ({ Effect }: { Effect: string }) => Effect === 'Deny',
    ),
  ).toBe(true);

  for (const type of [
    'AWS::CloudFront::Distribution',
    'AWS::CloudFront::Function',
    'AWS::WAFv2::WebACL',
    'AWS::PricingPlanManager::Subscription',
    'AWS::Route53::HostedZone',
    'AWS::CertificateManager::Certificate',
    'Custom::CDKBucketDeployment',
    'AWS::AppConfig::Application',
    'AWS::Cognito::UserPool',
    'AWS::Lambda::Url',
  ]) {
    template.resourceCountIs(type, 0);
  }
  const json = JSON.stringify(template.toJSON());
  expect(json).not.toMatch(/sso:|identitystore:|runtime-config\.json/);
  expect(json).not.toMatch(
    /PortalSamlAcsUrl|PortalSamlIssuer|PortalIdentityCenterRegion/,
  );
  expect(json).not.toContain(identityCenterRegion);
  expect(json).not.toMatch(/BootstrapVersion|Custom::ApiGatewayAccount/);
});

it('adds only an exact read-only CloudFront OAC grant from the verified distribution readback', () => {
  const template = hosting({ bindDistribution: true });
  const [bucket] = Object.keys(template.findResources('AWS::S3::Bucket'));
  const initial = hosting();
  const active = hosting({ accessMode: 'active', bindDistribution: true });
  for (const type of [
    'AWS::S3::Bucket',
    'AWS::S3::BucketPolicy',
    'AWS::ApiGateway::RestApi',
    'AWS::Lambda::Function',
  ]) {
    expect(Object.keys(template.findResources(type))).toEqual(
      Object.keys(initial.findResources(type)),
    );
    expect(Object.keys(active.findResources(type))).toEqual(
      Object.keys(initial.findResources(type)),
    );
  }
  const [policy] = Object.values(
    template.findResources('AWS::S3::BucketPolicy'),
  );
  expect(
    policy.Properties.PolicyDocument.Statement.filter(
      ({ Effect }: { Effect: string }) => Effect === 'Allow',
    ),
  ).toEqual([
    {
      Action: 's3:GetObject',
      Effect: 'Allow',
      Principal: { Service: 'cloudfront.amazonaws.com' },
      Condition: { StringEquals: { 'AWS:SourceArn': distributionArn } },
      Resource: { 'Fn::Join': ['', [{ 'Fn::GetAtt': [bucket, 'Arn'] }, '/*']] },
    },
  ]);
  const { Type, AllowedPattern, Default } =
    template.toJSON().Parameters.PortalDistributionId;
  expect(Type).toBe('String');
  expect(Default).toBeUndefined();
  const format = new RegExp(AllowedPattern);
  expect('E123EXAMPLE').toMatch(format);
  for (const unscoped of [
    '*',
    'foreign/E123EXAMPLE',
    'arn:aws:cloudfront::999988887777:distribution/E123EXAMPLE',
  ]) {
    expect(unscoped).not.toMatch(format);
  }
  expect(template.toJSON().Parameters).not.toHaveProperty('PortalDefaultHost');
  expect(() => hosting({ accessMode: 'active' })).toThrow(/distribution/i);
});

it('checks origin at an uncached request authorizer on every gateway method and in the FastAPI runtime', () => {
  const template = hosting();
  const [api] = Object.keys(template.findResources('AWS::ApiGateway::RestApi'));
  template.hasResourceProperties('AWS::ApiGateway::RestApi', {
    EndpointConfiguration: { Types: ['REGIONAL'] },
  });
  const functions = Object.entries(
    template.findResources('AWS::Lambda::Function'),
  );
  expect(
    functions.map(([, resource]) => resource.Properties.Handler).sort(),
  ).toEqual([
    'index.authHandler',
    'index.sessionAuthorizer',
    'portal_api.authorizer.origin_handler',
    'portal_api.cost_reader.lambda_handler',
    'portal_api.main.lambda_handler',
  ]);
  for (const [, resource] of functions) {
    if (
      resource.Properties.Handler !== 'portal_api.cost_reader.lambda_handler'
    ) {
      expect(resource.Properties.Environment.Variables).toMatchObject({
        PORTAL_ORIGIN_VALUE: { Ref: 'PortalOriginValue' },
        PORTAL_ACCESS_MODE: 'closed',
      });
    }
    const prefix = resource.Properties.Handler.startsWith('index.')
      ? 'AuthLambda'
      : 'Lambda';
    expect(resource.Properties.Code).toEqual({
      S3Bucket: { Ref: `${prefix}AssetBucket` },
      S3Key: { Ref: `${prefix}AssetKey` },
      S3ObjectVersion: { Ref: `${prefix}AssetObjectVersion` },
    });
  }
  template.hasParameter('PortalOriginValue', {
    NoEcho: true,
    Type: 'String',
    AllowedPattern: '^[0-9a-f]{64}$',
  });
  expect(template.toJSON().Parameters.PortalOriginValue).not.toHaveProperty(
    'Default',
  );
  expect(JSON.stringify(template.toJSON().Outputs)).not.toContain(
    'PortalOriginValue',
  );
  const authorizers = Object.entries(
    template.findResources('AWS::ApiGateway::Authorizer'),
  );
  expect(authorizers).toHaveLength(2);
  const authHandlerId = functions.find(([, resource]) =>
    resource.Properties.Handler.endsWith('.origin_handler'),
  )?.[0];
  const originGate = authorizers.find(([, resource]) =>
    JSON.stringify(resource.Properties.AuthorizerUri).includes(
      `"${authHandlerId}"`,
    ),
  )?.[0];
  const sessionGate = authorizers.find(([id]) => id !== originGate)?.[0];
  expect(originGate).toBeDefined();
  for (const [, resource] of authorizers) {
    expect(resource.Properties).toMatchObject({
      Type: 'REQUEST',
      IdentitySource: 'method.request.header.X-Portal-Origin',
      AuthorizerResultTtlInSeconds: 0,
      RestApiId: { Ref: api },
    });
  }
  const resources = template.findResources('AWS::ApiGateway::Resource');
  function route(id: string): string {
    const properties = resources[id].Properties;
    return `${properties.ParentId.Ref ? route(properties.ParentId.Ref) : ''}/${properties.PathPart}`;
  }
  const methods = Object.values(
    template.findResources('AWS::ApiGateway::Method'),
  ).map(({ Properties: props }) => {
    const path = props.ResourceId.Ref ? route(props.ResourceId.Ref) : '/';
    expect(props.AuthorizationType).toBe('CUSTOM');
    expect(props.AuthorizerId).toEqual({
      Ref:
        path === '/auth' || path.startsWith('/auth/')
          ? originGate
          : sessionGate,
    });
    expect(props.Integration.Type).toBe('AWS_PROXY');
    return `${props.HttpMethod} ${path}`;
  });
  expect(methods.sort()).toEqual([
    'GET /',
    'GET /api',
    'GET /api/accounts',
    'GET /api/cost',
    'GET /api/pipelines',
    'GET /api/projects',
    'GET /auth',
    'GET /auth/login',
    'POST /auth/logout',
    'POST /auth/saml/acs',
  ]);
  const permissions = Object.values(
    template.findResources('AWS::Lambda::Permission'),
  );
  expect(permissions).toHaveLength(methods.length + authorizers.length);
  for (const { Properties: props } of permissions) {
    expect(props.Principal).toBe('apigateway.amazonaws.com');
    expect(props.Action).toBe('lambda:InvokeFunction');
    expect(JSON.stringify(props.SourceArn)).toContain(`"${api}"`);
    expect(JSON.stringify(props.SourceArn)).not.toContain('test-invoke-stage');
  }
  const [stage] = Object.values(
    template.findResources('AWS::ApiGateway::Stage'),
  );
  expect(JSON.stringify(stage.Properties)).not.toMatch(
    /PortalOriginValue|DataTraceEnabled":true/,
  );
});

it('refuses a static artifact contaminated with browser runtime config', () => {
  expect(() => hosting({}, 'runtime-config.json')).toThrow(
    /public runtime config/i,
  );
});

it('passes only the verified canonical host and selected mode to an activated runtime', () => {
  const template = hosting({
    accessMode: 'active',
    bindDistribution: true,
    canonicalHost: 'forge.example.com',
  });
  for (const { Properties } of Object.values(
    template.findResources('AWS::Lambda::Function'),
  )) {
    if (Properties.Handler === 'portal_api.cost_reader.lambda_handler')
      continue;
    expect(Properties.Environment.Variables).toMatchObject({
      PORTAL_ACCESS_MODE: 'active',
      PORTAL_CANONICAL_HOST: 'forge.example.com',
    });
  }
});

it('passes a constrained CloudFront-domain parameter to the active default-host runtime', () => {
  const template = hosting({ accessMode: 'active', bindDistribution: true });
  const { Type, AllowedPattern, Default } =
    template.toJSON().Parameters.PortalDefaultHost;
  expect(Type).toBe('String');
  expect(Default).toBeUndefined();
  expect('d123example.cloudfront.net').toMatch(new RegExp(AllowedPattern));
  expect('d123.cloudfront.net.example.com').not.toMatch(
    new RegExp(AllowedPattern),
  );
  for (const { Properties } of Object.values(
    template.findResources('AWS::Lambda::Function'),
  )) {
    if (Properties.Handler === 'portal_api.cost_reader.lambda_handler')
      continue;
    expect(Properties.Environment.Variables).toMatchObject({
      PORTAL_ACCESS_MODE: 'active',
      PORTAL_CANONICAL_HOST: { Ref: 'PortalDefaultHost' },
    });
  }
});

it('uses one private on-demand TTL table and separate minimum privileges bound to the installation readbacks', () => {
  const template = hosting({ accessMode: 'active', bindDistribution: true });
  template.resourceCountIs('AWS::DynamoDB::Table', 1);
  template.hasResourceProperties('AWS::DynamoDB::Table', {
    BillingMode: 'PAY_PER_REQUEST',
    TimeToLiveSpecification: { Enabled: true, AttributeName: 'expiresAt' },
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
    SSESpecification: { SSEEnabled: true },
  });
  const functions = Object.values(
    template.findResources('AWS::Lambda::Function'),
  ).map(({ Properties }) => Properties);
  const [table] = Object.keys(template.findResources('AWS::DynamoDB::Table'));
  const iam = Object.values(template.findResources('AWS::IAM::Policy')).map(
    ({ Properties }) => Properties,
  );
  for (const lambda of functions) {
    const role = lambda.Role['Fn::GetAtt'][0];
    const statements = iam
      .filter(({ Roles }) =>
        Roles.some(({ Ref }: { Ref: string }) => role === Ref),
      )
      .flatMap(({ PolicyDocument }) => PolicyDocument.Statement);
    if (!lambda.Handler.startsWith('index.')) {
      if (lambda.Handler.endsWith('.origin_handler'))
        expect(statements).toEqual([]);
      expect(lambda.Layers).toBeUndefined();
      continue;
    }
    const isAuth = lambda.Handler === 'index.authHandler';
    expect(lambda.Runtime).toBe('nodejs22.x');
    expect(lambda.Environment.Variables.PORTAL_STATE_TABLE).toEqual({
      Ref: table,
    });
    expect(lambda.Environment.Variables.PORTAL_SAML_ACS_URL).toEqual(
      isAuth ? { Ref: 'PortalSamlAcsUrl' } : undefined,
    );
    const actions = statements.flatMap(({ Action }) => Action);
    expect(actions.sort()).toEqual(
      [
        'dynamodb:GetItem',
        'identitystore:GetGroupMembershipId',
        'sso:ListAccountAssignments',
        ...(isAuth
          ? [
              'dynamodb:DeleteItem',
              'dynamodb:PutItem',
              'identitystore:GetUserId',
            ]
          : []),
      ].sort(),
    );
    const sso = statements.find(
      ({ Action }) => Action === 'sso:ListAccountAssignments',
    );
    expect(sso.Resource).toEqual([
      `arn:aws:sso:::account/${account}`,
      { Ref: 'PortalSsoInstanceArn' },
      { Ref: 'PortalOrganizationAdminArn' },
    ]);
    expect(sso.Condition).toEqual({
      StringEquals: {
        'aws:RequestedRegion': { Ref: 'PortalIdentityCenterRegion' },
      },
    });
    for (const statement of statements.filter(({ Action }) =>
      [Action].flat().some((action) => action.startsWith('dynamodb:')),
    )) {
      expect(statement.Resource).toEqual({ 'Fn::GetAtt': [table, 'Arn'] });
    }
  }
  const { Parameters, Outputs } = template.toJSON();
  expect(Outputs.SamlAudience.Value).toEqual(
    'urn:org-forge:portal:111122223333:us-west-2',
  );
  for (const parameter of [
    'AuthLambdaAssetBucket',
    'AuthLambdaAssetKey',
    'AuthLambdaAssetObjectVersion',
    'PortalSamlAcsUrl',
    'PortalSamlIssuer',
    'PortalSamlEntryPoint',
    'PortalSamlSigningCertificates',
    'PortalSamlSubjectAttribute',
    'PortalIdentityStoreId',
    'PortalIdentityStoreOwnerAccountId',
    'PortalOrgAdminsGroupId',
    'PortalSsoInstanceArn',
    'PortalOrganizationAdminArn',
    'PortalIdentityCenterRegion',
  ]) {
    expect(Parameters[parameter]).toMatchObject({ Type: 'String' });
    expect(Parameters[parameter]).not.toHaveProperty('Default');
  }
});

it('grants only the Python runtime exact version, pipeline and role reads in active hosting', () => {
  const template = hosting({ accessMode: 'active', bindDistribution: true });
  const getRuntime = (t: Template) =>
    Object.values(t.findResources('AWS::Lambda::Function')).find(
      ({ Properties }) =>
        Properties.Handler === 'portal_api.main.lambda_handler',
    )?.Properties;
  const runtime = getRuntime(template);
  const runtimeRole = runtime.Role['Fn::GetAtt'][0];
  expect(template.toJSON().Outputs.PortalRuntimeRoleArn.Value).toEqual(
    runtime.Role,
  );
  const closed = hosting({ bindDistribution: true });
  expect(getRuntime(closed).Role).toEqual(runtime.Role);
  expect(closed.toJSON().Outputs.PortalRuntimeRoleArn.Value).toEqual(
    runtime.Role,
  );
  expect(JSON.stringify(closed.toJSON())).not.toMatch(
    /PortalBindingBucket|PortalOrganizationsReaderRoleArn|codepipeline:/,
  );
  closed.resourceCountIs('AWS::IAM::Policy', 0);
  expect(runtime.Environment.Variables).toMatchObject({
    PORTAL_BINDING_BUCKET: { Ref: 'PortalBindingBucket' },
    PORTAL_BINDING_KEY: { Ref: 'PortalBindingKey' },
    PORTAL_BINDING_VERSION: { Ref: 'PortalBindingObjectVersion' },
    PORTAL_ORGANIZATIONS_READER_ROLE_ARN: {
      Ref: 'PortalOrganizationsReaderRoleArn',
    },
    PORTAL_HOME_REGION: homeRegion,
    PORTAL_ORG_INFRA_ACCOUNT: account,
  });
  for (const { Properties } of Object.values(
    template.findResources('AWS::Lambda::Function'),
  )) {
    if (Properties.Handler === runtime.Handler) continue;
    expect(JSON.stringify(Properties.Environment)).not.toMatch(
      /PORTAL_BINDING_|PORTAL_ORGANIZATIONS_READER_ROLE_ARN/,
    );
  }
  const policies = Object.values(template.findResources('AWS::IAM::Policy'));
  const statements = policies.flatMap(({ Condition, Properties: props }) =>
    props.PolicyDocument.Statement.filter(
      ({ Action, Resource }: { Action: string | string[]; Resource: object }) =>
        JSON.stringify(Resource) !==
          '{"Ref":"PortalBillingMetricsReaderRoleArn"}' &&
        [Action]
          .flat()
          .some((action) =>
            /^(s3:|sts:|codepipeline:|organizations:)/.test(action),
          ),
    ).map((statement: object) => {
      expect(props.Roles).toEqual([{ Ref: runtimeRole }]);
      return {
        ...statement,
        ...(Condition ? { ConditionName: Condition } : {}),
      };
    }),
  );
  const pipelineActions = [
    'codepipeline:ListPipelineExecutions',
    'codepipeline:GetPipelineState',
  ];
  const split = (param: string) => ({ 'Fn::Split': [',', { Ref: param }] });
  expect(statements).toHaveLength(5);
  expect(statements).toEqual(
    expect.arrayContaining([
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Resource: { Ref: 'PortalOrganizationsReaderRoleArn' },
      },
      {
        Effect: 'Allow',
        Action: pipelineActions,
        Resource: { Ref: 'PortalOrganizationPipelineArn' },
      },
      {
        Effect: 'Allow',
        Action: pipelineActions,
        Resource: split('PortalLocalProjectPipelineArns'),
        ConditionName: 'HasLocalProjectPipelines',
      },
      {
        Effect: 'Allow',
        Action: 'sts:AssumeRole',
        Resource: split('PortalRegisteredPipelineReaderRoleArns'),
        ConditionName: 'HasRegisteredPipelineReaders',
      },
      {
        Effect: 'Allow',
        Action: 's3:GetObjectVersion',
        Resource: {
          'Fn::Join': [
            '',
            [
              'arn:aws:s3:::',
              { Ref: 'PortalBindingBucket' },
              '/',
              { Ref: 'PortalBindingKey' },
            ],
          ],
        },
        Condition: {
          StringEquals: {
            's3:VersionId': { Ref: 'PortalBindingObjectVersion' },
          },
        },
      },
    ]),
  );
  const { Parameters, Conditions } = template.toJSON();
  for (const [name, param] of [
    ['HasLocalProjectPipelines', 'PortalLocalProjectPipelineArns'],
    ['HasRegisteredPipelineReaders', 'PortalRegisteredPipelineReaderRoleArns'],
  ] as const) {
    expect(Parameters[param].Default).toBe('');
    expect(Conditions[name]).toEqual({
      'Fn::Not': [{ 'Fn::Equals': [{ Ref: param }, ''] }],
    });
  }
  for (const [parameter, accepted, rejected] of [
    [
      'PortalOrganizationPipelineArn',
      'arn:aws:codepipeline:us-west-2:111122223333:OrgForgeOrganizationPipeline',
      'arn:aws:codepipeline:us-west-2:999999999999:OrgForgeOrganizationPipeline',
    ],
    [
      'PortalLocalProjectPipelineArns',
      'arn:aws:codepipeline:us-east-2:111122223333:registered',
      'arn:aws:codepipeline:us-east-2:111122223333:*',
    ],
    [
      'PortalRegisteredPipelineReaderRoleArns',
      'arn:aws:iam::999999999999:role/read/VerifiedReader',
      'arn:aws:iam::999999999999:root',
    ],
    ['PortalBindingKey', 'portal/release/data.json', 'portal/*'],
    ['PortalBindingObjectVersion', 's3version+123=', 'null'],
  ]) {
    const pattern = new RegExp(Parameters[parameter].AllowedPattern);
    expect(accepted).toMatch(pattern);
    expect(rejected).not.toMatch(pattern);
  }
});

it('isolates the payer reader, invokes only its immutable version and keeps the closed identity inert', () => {
  const template = hosting({ accessMode: 'active', bindDistribution: true });
  const closed = hosting({ bindDistribution: true });
  const find = (t: Template, handler: string) =>
    Object.entries(t.findResources('AWS::Lambda::Function')).find(
      ([, value]) => value.Properties.Handler === handler,
    );
  const reader = find(template, 'portal_api.cost_reader.lambda_handler');
  expect(reader).toBeDefined();
  if (!reader) return;
  const [readerId, { Properties: props }] = reader;
  const readerRole = props.Role['Fn::GetAtt'][0];
  const runtime = find(template, 'portal_api.main.lambda_handler')?.[1]
    .Properties;
  const runtimeRole = runtime.Role['Fn::GetAtt'][0];
  expect(readerRole).not.toBe(runtimeRole);
  const closedReader = find(closed, 'portal_api.cost_reader.lambda_handler');
  expect(closedReader?.[0]).toBe(readerId);
  expect(closedReader?.[1].Properties.Role).toEqual(props.Role);
  expect(closedReader?.[1].Properties.Environment).toBeUndefined();
  closed.resourceCountIs('AWS::Lambda::Version', 0);
  expect(JSON.stringify(closed.toJSON())).not.toContain(
    'PortalBillingMetricsReaderRoleArn',
  );
  expect(
    JSON.stringify(closed.findResources('AWS::Lambda::Permission')),
  ).not.toContain(readerId);
  closed.resourceCountIs('AWS::IAM::Policy', 0);
  expect(
    template.toJSON().Outputs.PortalPayerReaderExecutionRoleArn.Value,
  ).toEqual(props.Role);
  expect(
    closed.toJSON().Outputs.PortalPayerReaderExecutionRoleArn.Value,
  ).toEqual(props.Role);
  expect(props.Code).toEqual(runtime.Code);
  expect(props.Environment.Variables).toEqual({
    PORTAL_BILLING_METRICS_ROLE_ARN: {
      Ref: 'PortalBillingMetricsReaderRoleArn',
    },
  });
  expect(props.FunctionName).toBe('OrgForgePortalPayerReader');
  expect(props.Layers).toBeUndefined();
  const readerIam =
    template.findResources('AWS::IAM::Role')[readerRole].Properties;
  expect(readerIam.ManagedPolicyArns).toBeUndefined();
  expect(readerIam.Policies).toBeUndefined();
  const versions = Object.entries(
    template.findResources('AWS::Lambda::Version'),
  );
  expect(versions).toHaveLength(1);
  const [versionId, version] = versions[0];
  expect(version.Properties).toMatchObject({
    FunctionName: { Ref: readerId },
    CodeSha256: { Ref: 'PortalPythonZipCodeSha256' },
    Description: {
      'Fn::Join': [
        '',
        expect.arrayContaining([
          props.Role,
          { Ref: 'PortalBillingMetricsReaderRoleArn' },
        ]),
      ],
    },
  });
  expect(version.DependsOn).toContain(readerId);
  expect(runtime.Environment.Variables.PORTAL_PAYER_READER_VERSION_ARN).toEqual(
    { Ref: versionId },
  );
  expect(template.toJSON().Outputs.PortalPayerReaderVersionArn.Value).toEqual({
    Ref: versionId,
  });
  const { Parameters } = template.toJSON();
  expect(
    'arn:aws:iam::222233334444:role/OrgForgePortalBillingMetricsReader',
  ).not.toMatch(
    new RegExp(
      Parameters.PortalRegisteredPipelineReaderRoleArns.AllowedPattern,
    ),
  );
  const statements = Object.values(
    template.findResources('AWS::IAM::Policy'),
  ).flatMap(({ Properties }) =>
    Properties.PolicyDocument.Statement.map((statement: object) => ({
      roles: Properties.Roles,
      statement,
    })),
  );
  const billingStatements = statements.filter((item) =>
    JSON.stringify(item).match(
      /lambda:InvokeFunction|PortalBillingMetricsReaderRoleArn|cloudwatch:|ce:/,
    ),
  );
  expect(billingStatements).toHaveLength(2);
  expect(billingStatements).toEqual(
    expect.arrayContaining([
      {
        roles: [{ Ref: runtimeRole }],
        statement: {
          Effect: 'Allow',
          Action: 'lambda:InvokeFunction',
          Resource: { Ref: versionId },
        },
      },
      {
        roles: [{ Ref: readerRole }],
        statement: {
          Effect: 'Allow',
          Action: 'sts:AssumeRole',
          Resource: { Ref: 'PortalBillingMetricsReaderRoleArn' },
        },
      },
    ]),
  );
  expect(
    JSON.stringify(template.findResources('AWS::Lambda::Permission')),
  ).not.toContain(readerId);
});

it('changes the version replacement description for a reader timeout-only update', () => {
  const active = { accessMode: 'active', bindDistribution: true } as const;
  const before = hosting(active);
  const seconds = Duration.seconds;
  // Change only the reader's timeout without adding a deployment input.
  const timeout = vi
    .spyOn(Duration, 'seconds')
    .mockImplementation((value) => seconds(value === 12 ? 13 : value));
  let after: Template;
  try {
    after = hosting(active);
  } finally {
    timeout.mockRestore();
  }

  const [[readerId, { Properties: beforeReader }]] = Object.entries(
    before.findResources('AWS::Lambda::Function', {
      Properties: { FunctionName: 'OrgForgePortalPayerReader' },
    }),
  );
  expect(beforeReader.Timeout).toBe(12);
  expect(
    after.findResources('AWS::Lambda::Function')[readerId].Properties,
  ).toEqual({ ...beforeReader, Timeout: 13 });
  const [[versionId, { Properties: beforeVersion }]] = Object.entries(
    before.findResources('AWS::Lambda::Version'),
  );
  const { Properties: afterVersion } = after.findResources(
    'AWS::Lambda::Version',
  )[versionId];
  expect(afterVersion).toEqual({
    ...beforeVersion,
    Description: afterVersion.Description,
  });
  expect(afterVersion.Description).not.toEqual(beforeVersion.Description);
});

it('cannot stage the payer on an unbound regional stack', () => {
  expect(() => hosting({ stagePayerReader: true })).toThrow(
    /payer.*distribution-bound/i,
  );
});

it('keeps the version replacement properties stable on an unchanged redeployment', () => {
  const active = { accessMode: 'active', bindDistribution: true } as const;
  const before = hosting(active);
  const after = hosting(active);
  expect(after.findResources('AWS::Lambda::Version')).toEqual(
    before.findResources('AWS::Lambda::Version'),
  );
});
