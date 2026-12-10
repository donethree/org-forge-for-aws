import { expect, test } from 'vitest';
import { scpListSchema } from '../lib/policies/catalog/contracts.js';
import { renderScp } from '../lib/policies/catalog/registry.js';
import { assertDenyDocument } from '../lib/policies/compiler.js';

const render = (value: unknown) => renderScp(scpListSchema('project').parse([value])[0]);

test('member direct-root denial leaves centrally assumed root sessions outside the deny', () => {
  expect(render('identity.deny-direct-member-root-use')).toEqual([{
    Sid: 'DenyDirectMemberRootUse', Effect: 'Deny', Resource: '*', Action: ['*'],
    Condition: { ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:root' }, Null: { 'aws:AssumedRoot': 'true' } },
  }]);
});

test('IAM credential perimeter combines independent source-IP and VPC alternatives without denying service forwarding', () => {
  expect(render({ id: 'identity.restrict-iam-user-network', allowedCidrs: ['192.0.2.0/24'], allowedVpcIds: ['vpc-0123456789abcdef0'] })[0]).toMatchObject({
    Effect: 'Deny', Resource: '*', Condition: {
      ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:user/*' },
      BoolIfExists: { 'aws:ViaAWSService': 'false' },
      NotIpAddressIfExists: { 'aws:SourceIp': ['192.0.2.0/24'] },
      StringNotEqualsIfExists: { 'aws:SourceVpc': ['vpc-0123456789abcdef0'] },
    },
  });
  expect(scpListSchema('root').safeParse([{ id: 'identity.restrict-iam-user-network', allowedCidrs: [], allowedVpcIds: [] }]).success).toBe(false);
  expect(scpListSchema('root').safeParse([{ id: 'identity.restrict-iam-user-network', allowedCidrs: ['0.0.0.0/0'] }]).success).toBe(false);
});

test('service-specific credential denial renders only the named service conditions', () => {
  expect(render({ id: 'identity.deny-service-specific-credentials', serviceNames: ['logs.amazonaws.com', 'bedrock.amazonaws.com'] })[0]).toMatchObject({
    Effect: 'Deny', Resource: '*', Action: ['iam:CreateServiceSpecificCredential'],
    Condition: { StringEquals: { 'iam:ServiceSpecificCredentialServiceName': ['bedrock.amazonaws.com', 'logs.amazonaws.com'] } },
  });
});

test('Bedrock long-term bearer credentials use service-specific contexts and never share a condition', () => {
  const statements = render('ai.deny-bedrock-long-term-bearer-use');
  expect(statements.map((s) => [s.Action, s.Condition])).toEqual([
    [['bedrock:CallWithBearerToken'], { StringEquals: { 'bedrock:BearerTokenType': 'LONG_TERM' } }],
    [['bedrock-mantle:CallWithBearerToken'], { StringEquals: { 'bedrock-mantle:BearerTokenType': 'LONG_TERM' } }],
  ]);
});

test('Bedrock direct model allowlist excludes approved foundation ARNs without requiring a project context key', () => {
  const model = 'arn:aws:bedrock:us-west-2::foundation-model/approved-model-v1:0';
  const statement = {
    Sid: 'DenyUnapprovedBedrockFoundationModels', Effect: 'Deny', Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
    NotResource: [model],
  };
  expect(render({ id: 'ai.restrict-bedrock-models', modelArns: [model] })).toEqual([statement]);
  expect(() => assertDenyDocument({ Version: '2012-10-17', Statement: [statement] })).not.toThrow();
  expect(() => assertDenyDocument({ Version: '2012-10-17', Statement: [{ ...statement, Resource: '*' }] })).toThrow(/deny statement/);
  expect(() => assertDenyDocument({ Version: '2012-10-17', Statement: [{ ...statement, NotResource: [] }] })).toThrow(/deny statement/);
});

test('cross-region inference exceptions only match the named profile on supported invocation paths', () => {
  const id = 'region.restrict-requested-regions-with-bedrock-profiles';
  const arn = 'arn:aws:bedrock:us-west-2:111111111111:inference-profile/us.example-model-v1:0';
  const selection = { id, allowedRegions: ['us-west-2'], inferenceProfileArns: [arn] };
  const statements = render(selection);
  expect(statements[0].NotAction).toContain('bedrock:InvokeModel');
  expect(statements[0].NotAction).not.toContain('bedrock:CreateModelInvocationJob');
  expect(statements[1]).toMatchObject({ Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'], Condition: {
    StringNotEquals: { 'aws:RequestedRegion': ['us-west-2'] }, ArnNotEquals: { 'bedrock:InferenceProfileArn': [arn] },
  } });
  expect(scpListSchema('root').safeParse([selection, { id: 'region.restrict-requested-regions', allowedRegions: ['us-west-2'] }]).success).toBe(true);
  expect(scpListSchema('root').safeParse([{ ...selection, inferenceProfileArns: [arn + '*'] }]).success).toBe(false);
});

test('pre-suspension only denies requests by principals belonging to named accounts', () => {
  const [statement] = render({ id: 'organization.suspend-member-account-use', accountIds: ['111111111111'] });
  expect(statement.Condition).toEqual({ StringEquals: { 'aws:PrincipalAccount': ['111111111111'] } });
  expect(statement.NotAction).toContain('support:*');
  expect(statement.NotAction).not.toContain('sts:*');
});
