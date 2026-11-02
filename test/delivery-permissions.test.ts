import { App, Stack } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Template } from 'aws-cdk-lib/assertions';
import { beforeAll, expect, test } from 'vitest';
import matrix from './fixtures/delivery-provider-permissions.json' with { type: 'json' };
import { buildDeliveryContract, deliveryAuthorizationDigest } from '../lib/project-delivery/contract.js';
import { effectiveAllow, policyDecision } from './fixtures/authorization.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { sourceProjectStatements, projectBoundaryStatements } from '../lib/project-delivery/permissions.js';
import { deliveryNames } from '../lib/project-delivery/names.js';

const c = deliveryFixture().contract; const other = deliveryFixture('other').contract;
const prefix = c.pipeline.stackPrefix; const lower = prefix.toLowerCase();
const n = deliveryNames(c.installationId, c.projectKey);
const role = `arn:aws:iam::333333333333:role/${prefix}Build`;
const stackArn = `arn:aws:cloudformation:us-west-2:333333333333:stack/${prefix}Pipeline/native`;
const keyArn = 'arn:aws:kms:us-west-2:333333333333:key/key-a';
const tags = { 'aws:RequestTag/org-forge:installation': c.installationId, 'aws:RequestTag/org-forge:project': 'payments',
  'aws:ResourceTag/org-forge:installation': c.installationId, 'aws:ResourceTag/org-forge:project': 'payments' };
const context = { ...tags, 'aws:RequestedRegion': 'us-west-2', 'aws:TagKeys': ['cost'], 'iam:PermissionsBoundary': c.boundaryArn,
  'aws:ResourceTag/org-forge:authorization-revision': deliveryAuthorizationDigest(c), 'aws:ResourceTag/org-forge:toolkit-role': 'deploy',
  'iam:PassedToService': 'codebuild.amazonaws.com', 'cloudformation:RoleArn': c.bootstrap['us-west-2'].cfnExecutionRoleArn };
let boundary: any[]; let inactive: any[]; let policies: Record<string, any[]>;
beforeAll(() => {
  const stack = new Stack(new App(), 'Profiles', { env: { account: '333333333333', region: 'us-west-2' } });
  const bound = new iam.ManagedPolicy(stack, 'Boundary', { statements: projectBoundaryStatements(c, true) });
  new iam.ManagedPolicy(stack, 'Inactive', { statements: projectBoundaryStatements(c, false) });
  for (const actor of ['author', 'initializer', 'runtime', 'cfn-execution'] as const) {
    const identity = new iam.Role(stack, actor, { roleName: `Test-${actor}`, assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      ...(actor === 'author' ? {} : { permissionsBoundary: bound }) });
    identity.attachInlinePolicy(new iam.Policy(stack, `${actor}Policy`, { statements: sourceProjectStatements(c, actor) }));
  }
  const template = Template.fromStack(stack);
  const managed = Object.entries(template.findResources('AWS::IAM::ManagedPolicy'));
  boundary = (managed.find(([id]) => id.startsWith('Boundary'))![1] as any).Properties.PolicyDocument.Statement;
  inactive = (managed.find(([id]) => id.startsWith('Inactive'))![1] as any).Properties.PolicyDocument.Statement;
  policies = Object.fromEntries(Object.values(template.findResources('AWS::IAM::Policy')).map((p: any) => {
    const ref = p.Properties.Roles[0].Ref;
    const roleResource: any = template.toJSON().Resources[ref];
    return [roleResource.Properties.RoleName.replace('Test-', ''), p.Properties.PolicyDocument.Statement];
  }));
});
const allowed = (actor: string, action: string, resource: string, overrides = {}) => effectiveAllow(policies[actor], actor === 'author' ? undefined : boundary, action, resource, { ...context, ...overrides });

test('each caller can deploy only its namespaced source stack through its exact execution role', () => {
  for (const actor of ['author', 'initializer', 'runtime']) {
    expect(allowed(actor, 'cloudformation:CreateChangeSet', stackArn)).toBe(true);
    expect(allowed(actor, 'cloudformation:ExecuteChangeSet', stackArn)).toBe(true);
    expect(allowed(actor, 'cloudformation:DescribeStacks', stackArn.replace(`${prefix}Pipeline`, c.source.foundationStackName))).toBe(true);
    for (const badRole of ['arn:aws:iam::333333333333:role/Administrator', other.bootstrap['us-west-2'].cfnExecutionRoleArn, '']) {
      expect(allowed(actor, 'cloudformation:CreateChangeSet', stackArn, { 'cloudformation:RoleArn': badRole })).toBe(false);
    }
    for (const stack of [c.source.foundationStackName, n.initializerStackName, 'CDKToolkit', other.pipeline.stackName]) {
      expect(allowed(actor, 'cloudformation:CreateChangeSet', stackArn.replace(`${prefix}Pipeline`, stack))).toBe(false);
    }
    expect(allowed(actor, 'cloudformation:CreateChangeSet', stackArn.replace('333333333333', '111111111111'))).toBe(false);
    expect(allowed(actor, 'cloudformation:CreateChangeSet', stackArn.replace('us-west-2', 'ap-south-1'), { 'aws:RequestedRegion': 'ap-south-1' })).toBe(false);
  }
});

test('current provider CRUD matrix works under the synthesized bounded execution profile', () => {
  const resources: Record<string, string> = {
    pipeline: `arn:aws:codepipeline:us-west-2:333333333333:${prefix}Delivery`, build: `arn:aws:codebuild:us-west-2:333333333333:project/${prefix}Build`,
    rule: `arn:aws:events:us-west-2:333333333333:rule/${prefix}Source`, bucket: `arn:aws:s3:::${lower}artifacts`, bucketPolicy: `arn:aws:s3:::${lower}artifacts`,
    key: keyArn, alias: `arn:aws:kms:us-west-2:333333333333:alias/${lower}artifacts`, role,
    policy: role, managedPolicy: `arn:aws:iam::333333333333:policy/${prefix}Generated`, logGroup: `arn:aws:logs:us-west-2:333333333333:log-group:/aws/codebuild/${prefix}Build:*`,
  };
  const global = new Set(['kms:CreateKey', 'kms:ListAliases', 'logs:DescribeLogGroups', 'logs:DescribeIndexPolicies', 'logs:DescribeResourcePolicies']);
  for (const [provider, actions] of Object.entries(matrix.supportedCrud)) for (const action of actions) {
    const resource = global.has(action) ? '*' : ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'].includes(action) ? role : resources[provider];
    expect(allowed('cfn-execution', action, resource), `${provider} ${action} ${resource}`).toBe(true);
  }
  // KMS alias operations authorize both the project alias and the tagged key.
  expect(allowed('cfn-execution', 'kms:CreateAlias', keyArn)).toBe(true);
});

test('generated roles cannot shed or replace their maximum boundary, including policy-variable requests', () => {
  for (const bad of [undefined, other.boundaryArn, '${aws:PrincipalTag/boundary}']) {
    expect(allowed('cfn-execution', 'iam:CreateRole', role, { 'iam:PermissionsBoundary': bad })).toBe(false);
    expect(allowed('cfn-execution', 'iam:PutRolePermissionsBoundary', role, { 'iam:PermissionsBoundary': bad })).toBe(false);
  }
  for (const action of ['iam:DeleteRolePermissionsBoundary', 'iam:CreatePolicyVersion', 'iam:SetDefaultPolicyVersion', 'iam:DeletePolicyVersion', 'iam:DeletePolicy']) {
    expect(allowed('cfn-execution', action, action.includes('Boundary') ? role : c.boundaryArn)).toBe(false);
  }
  expect(allowed('cfn-execution', 'iam:PutRolePolicy', `arn:aws:iam::333333333333:role/${n.authorRoleName}`)).toBe(false);
});

test('PassRole is scoped to bounded generated roles and exact CFN execution roles/services, never foreign or unbounded identities', () => {
  expect(allowed('cfn-execution', 'iam:PassRole', role)).toBe(true);
  for (const bad of ['arn:aws:iam::333333333333:role/Administrator', `arn:aws:iam::333333333333:role/${other.pipeline.stackPrefix}Build`, 'arn:aws:iam::111111111111:role/OrgForgeDeploymentRole']) {
    expect(allowed('cfn-execution', 'iam:PassRole', bad)).toBe(false);
  }
  expect(allowed('cfn-execution', 'iam:PassRole', role, { 'iam:PassedToService': 'lambda.amazonaws.com' })).toBe(false);
  expect(effectiveAllow([{ Effect: 'Allow', Action: '*', Resource: '*' }], boundary, 'iam:PassRole', role, { ...context, 'iam:PassedToService': 'lambda.amazonaws.com' })).toBe(false);
  expect(allowed('initializer', 'iam:PassRole', c.bootstrap['us-west-2'].cfnExecutionRoleArn, { 'iam:PassedToService': 'cloudformation.amazonaws.com' })).toBe(true);
  expect(allowed('initializer', 'iam:PassRole', c.bootstrap['us-west-2'].cfnExecutionRoleArn)).toBe(false);
});

test('tagged keys and namespaced buckets do not grant access to preexisting/foreign resources or untagged key creation', () => {
  for (const action of ['kms:CreateKey', 'kms:PutKeyPolicy', 'kms:Decrypt']) {
    const r = action === 'kms:CreateKey' ? '*' : keyArn;
    expect(allowed('cfn-execution', action, r)).toBe(true);
    expect(allowed('cfn-execution', action, r, { 'aws:RequestTag/org-forge:project': undefined, 'aws:ResourceTag/org-forge:project': undefined })).toBe(false);
    expect(allowed('cfn-execution', action, r, { 'aws:RequestTag/org-forge:project': 'other', 'aws:ResourceTag/org-forge:project': 'other' })).toBe(false);
  }
  expect(allowed('cfn-execution', 's3:CreateBucket', `arn:aws:s3:::${lower}artifacts`)).toBe(true);
  for (const bucket of ['org-forge-controller', `${other.pipeline.stackPrefix.toLowerCase()}artifacts`, 'cdk-hnb659fds-assets-333333333333-us-west-2']) {
    expect(allowed('cfn-execution', 's3:PutBucketPolicy', `arn:aws:s3:::${bucket}`)).toBe(false);
  }
  for (const [action, resource] of [['iam:UntagRole', role], ['kms:UntagResource', keyArn]]) {
    expect(allowed('cfn-execution', action, resource, { 'aws:TagKeys': ['cost', 'org-forge:project'] })).toBe(false);
  }
  expect(allowed('cfn-execution', 'kms:TagResource', keyArn, { 'aws:TagKeys': ['org-forge:project'], 'aws:RequestTag/org-forge:project': 'other' })).toBe(false);
});

test('only protected author writes project source; arbitrary generated policies cannot grant protected delivery writes', () => {
  expect(allowed('author', 'codecommit:GitPush', c.repository.arn)).toBe(true);
  for (const actor of ['initializer', 'runtime', 'cfn-execution']) {
    expect(allowed(actor, 'codecommit:GitPush', c.repository.arn)).toBe(false);
    expect(effectiveAllow([{ Effect: 'Allow', Action: '*', Resource: '*' }], boundary, 'codecommit:GitPush', c.repository.arn, context)).toBe(false);
    expect(allowed(actor, 'codecommit:GitPull', c.repository.arn)).toBe(true);
    expect(allowed(actor, 'codecommit:GitPull', other.repository.arn)).toBe(false);
  }
});

test('own source/member deployment assumptions work but foreign/default toolkit/control plane/workloads do not', () => {
  expect(allowed('runtime', 'sts:AssumeRole', c.members.prod.bootstrap['us-east-1'].deployRoleArn)).toBe(true);
  expect(allowed('runtime', 'sts:AssumeRole', c.bootstrap['us-west-2'].fileRoleArn)).toBe(true);
  for (const overrides of [{ 'aws:ResourceTag/org-forge:authorization-revision': undefined }, { 'aws:ResourceTag/org-forge:authorization-revision': 'old' }, { 'aws:ResourceTag/org-forge:toolkit-role': 'cfn-exec' }]) {
    expect(effectiveAllow([{ Effect: 'Allow', Action: '*', Resource: '*' }], boundary, 'sts:AssumeRole', c.bootstrap['us-west-2'].deployRoleArn, { ...context, ...overrides } as any)).toBe(false);
  }
  for (const arn of [other.bootstrap['us-west-2'].deployRoleArn, 'arn:aws:iam::111111111111:role/OrgForgeDeploymentRole', 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole',
    'arn:aws:iam::333333333333:role/cdk-hnb659fds-deploy-role-333333333333-us-west-2', `arn:aws:iam::333333333333:role/${n.authorRoleName}`]) {
    expect(allowed('runtime', 'sts:AssumeRole', arn)).toBe(false);
  }
  for (const action of ['lambda:CreateFunction', 'ec2:RunInstances', 'cloudformation:CreateStackSet', 'iam:CreateUser']) {
    expect(effectiveAllow([{ Effect: 'Allow', Action: '*', Resource: '*' }], boundary, action, '*', context)).toBe(false);
  }
  expect(allowed('cfn-execution', 'cloudformation:CreateStack', stackArn)).toBe(false);
});

test('boundaries fit the real IAM maximum and inactive mode explicitly fences existing sessions', () => {
  expect(JSON.stringify({ Version: '2012-10-17', Statement: boundary }).length).toBeLessThanOrEqual(6144);
  for (const statements of Object.values(policies)) expect(JSON.stringify({ Version: '2012-10-17', Statement: statements }).length).toBeLessThanOrEqual(10240);
  for (const [action, resource] of [['sts:AssumeRole', c.members.beta.bootstrap['us-west-2'].deployRoleArn], ['s3:GetObject', `arn:aws:s3:::${lower}artifacts/x`], ['codecommit:GitPull', c.repository.arn]]) {
    expect(policyDecision(inactive, action, resource, context)).toBe('deny');
  }
});

test('an oversized regional authorization envelope refuses locally instead of emitting an undeployable boundary', () => {
  const f = deliveryFixture();
  f.config.projects[0].environments.beta!.deployRegions = ['ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'eu-central-1', 'eu-north-1', 'ca-central-1', 'sa-east-1', 'eu-west-1'];
  const large = buildDeliveryContract({ ...f, projectKey: 'payments', state: 'ready' });
  expect(() => projectBoundaryStatements(large, true)).toThrow(/boundary.*6144|IAM.*capacity/i);
});

test('pending-to-ready publication does not invalidate already verified toolkit authorization', () => {
  const pending = projectBoundaryStatements({ ...c, state: 'pending' }, true).map((s) => s.toStatementJson());
  expect(pending).toEqual(projectBoundaryStatements(c, true).map((s) => s.toStatementJson()));
});

test('evaluator handles explicit Deny, NotResource, IfExists and IAM policy-variable/multivalue contexts independently', () => {
  const statements = [{ Effect: 'Allow', Action: '*', Resource: '*' }, { Effect: 'Deny', Action: 's3:*', NotResource: 'arn:aws:s3:::${aws:PrincipalTag/project}-*' }];
  expect(policyDecision(statements, 's3:GetObject', 'arn:aws:s3:::a-assets/x', { 'aws:PrincipalTag/project': 'a' })).toBe('allow');
  expect(policyDecision(statements, 's3:GetObject', 'arn:aws:s3:::b-assets/x', { 'aws:PrincipalTag/project': 'a' })).toBe('deny');
  expect(policyDecision([{ Effect: 'Deny', Action: '*', Resource: '*', Condition: { StringNotEqualsIfExists: { guard: 'yes' } } }], 'iam:PassRole', '*')).toBe('deny');
});
