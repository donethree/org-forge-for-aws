import { z } from 'zod';
import { SUPPORTED_REGIONS } from '../../config/supported-regions.js';
import type { DenyStatement } from './registry.js';

const aws = 'https://docs.aws.amazon.com/service-authorization/latest/reference/';
const globalKeys = 'https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html';
const bedrock = `${aws}list_amazonbedrock.html`;
const iam = `${aws}list_awsidentityandaccessmanagementiam.html`;
export const bedrockProfileRegionScpId = 'region.restrict-requested-regions-with-bedrock-profiles';
// The existing endpoint policy uses these exact namespaces; keep the legacy document unchanged.
export const globalEndpointActions = ['cloudfront:*', 'iam:*', 'organizations:*', 'route53:*'] as const;

function oneOrMore<T extends z.ZodType<string>>(item: T) {
  return z.array(item).min(1).refine((values) => new Set(values).size === values.length, 'duplicate SCP parameter value');
}

function define<const Id extends string, const Shape extends Record<string, z.ZodType>>(id: Id, shape: Shape, reference: string,
  coverage: string, limitations: string, render: (value: z.output<z.ZodObject<Shape>>) => readonly DenyStatement[]) {
  const schema = z.strictObject({ ...shape, id: z.literal(id) });
  return { id, schema, description: { parameters: Object.keys(shape), coverage, limitations, prerequisites: '', references: [reference] },
    render(raw: unknown) { return render(schema.parse(raw) as unknown as z.output<z.ZodObject<Shape>>); } };
}

const publicCidrs = oneOrMore(z.union([z.cidrv4(), z.cidrv6()]).refine((cidr) => !cidr.endsWith('/0'), 'do not allow the entire address space'));
const vpcIds = oneOrMore(z.string().regex(/^vpc-(?:[a-f0-9]{8}|[a-f0-9]{17})$/));
const modelName = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const modelArn = /^arn:aws:bedrock:[a-z0-9-]+::foundation-model\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const profileArn = /^arn:aws:bedrock:[a-z0-9-]+:[0-9]{12}:inference-profile\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const rootArns = { ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:root' } };
const invocationActions = ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'] as const;

function perimeter<const Id extends string>(id: Id, sid: string, pattern: string, subject: string) {
  const control = define(id, { allowedCidrs: publicCidrs.optional(), allowedVpcIds: vpcIds.optional() }, globalKeys,
    `Deny direct calls from ${subject} unless the source public IP or VPC matches an approved entry.`,
    'Forwarded AWS service calls and selected service data-plane paths are outside this deny. Can block automation and console-dependent requests.',
    ({ allowedCidrs, allowedVpcIds }) => [{ Sid: sid, Effect: 'Deny', Resource: '*',
      NotAction: ['es:ES*', 'dax:GetItem', 'dax:BatchGetItem', 'dax:Query', 'dax:Scan', 'dax:PutItem', 'dax:UpdateItem', 'dax:DeleteItem',
        'dax:BatchWriteItem', 'dax:ConditionCheckItem', 'neptune-db:*', 'kafka-cluster:*', 'elasticfilesystem:Client*', 'rds-db:connect'],
      Condition: {
        ArnLike: { 'aws:PrincipalArn': pattern }, BoolIfExists: { 'aws:ViaAWSService': 'false' },
        ...(allowedCidrs ? { NotIpAddressIfExists: { 'aws:SourceIp': [...allowedCidrs].sort() } } : {}),
        ...(allowedVpcIds ? { StringNotEqualsIfExists: { 'aws:SourceVpc': [...allowedVpcIds].sort() } } : {}),
      },
    }]);
  return { ...control, schema: control.schema.refine((value) => Boolean(value.allowedCidrs || value.allowedVpcIds), 'specify at least one network allowlist') };
}

export const advancedControls = [
  perimeter('identity.restrict-iam-user-network', 'DenyIamUserOutsideApprovedNetworks', 'arn:aws:iam::*:user/*', 'IAM user principals'),
  perimeter('identity.restrict-identity-center-network', 'DenySsoRoleOutsideApprovedNetworks', 'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/*', 'Identity Center roles'),
  define('identity.restrict-member-root-network', { allowedCidrs: publicCidrs }, globalKeys,
    'Deny member-root requests unless AWS reports a source public IP in the approved CIDRs.', 'Can deny task-scoped and private endpoint requests; does not restrict sign-in or prove operator identity.',
    ({ allowedCidrs }) => [{ Sid: 'DenyMemberRootOutsideApprovedIps', Effect: 'Deny', Resource: '*', Action: ['*'],
      Condition: { ...rootArns, NotIpAddress: { 'aws:SourceIp': [...allowedCidrs].sort() } } }]),
  define('identity.deny-service-specific-credentials', { serviceNames: oneOrMore(z.string().regex(/^[a-z][a-z0-9-]*\.amazonaws\.com$/)) }, iam,
    'Deny service-specific credential creation for the named AWS service principals.', 'Does not revoke existing credentials or deny other services.',
    ({ serviceNames }) => [{ Sid: 'DenyNamedServiceCredentialCreation', Effect: 'Deny', Resource: '*', Action: ['iam:CreateServiceSpecificCredential'],
      Condition: { StringEquals: { 'iam:ServiceSpecificCredentialServiceName': [...serviceNames].sort() } } }]),
  define('ai.restrict-bedrock-models', { modelArns: oneOrMore(z.string().regex(modelArn)) }, bedrock,
    'Deny synchronous and streaming Bedrock invocations except on the specified exact foundation-model ARNs.',
    'For direct foundation model use; also denies evaluation against inference profiles, even with a Region exception. Does not govern batch jobs, entitlement or Mantle.',
    ({ modelArns }) => [{ Sid: 'DenyUnapprovedBedrockFoundationModels', Effect: 'Deny', Action: invocationActions, NotResource: [...modelArns].sort() }]),
  define('ai.restrict-bedrock-mantle-models', { allowedModelIds: oneOrMore(z.string().regex(modelName)) }, `${aws}list_bedrock-mantle.html`,
    'Deny Bedrock Mantle CreateInference unless the requested model ID is approved.', 'Does not govern other Bedrock APIs or project resources.',
    ({ allowedModelIds }) => [{ Sid: 'DenyUnapprovedBedrockMantleModels', Effect: 'Deny', Resource: '*', Action: ['bedrock-mantle:CreateInference'],
      Condition: { StringNotEquals: { 'bedrock-mantle:Model': [...allowedModelIds].sort() } } }]),
  define(bedrockProfileRegionScpId, { allowedRegions: oneOrMore(z.string().refine((value) => SUPPORTED_REGIONS.has(value), 'unsupported AWS Region')),
    inferenceProfileArns: oneOrMore(z.string().regex(profileArn)) }, bedrock,
    'Deny API requests outside the listed Regions except reviewed global endpoints and approved Bedrock inference profiles.',
    'Only applies the profile exception to InvokeModel and InvokeModelWithResponseStream. Not data residency or a permission grant.',
    ({ allowedRegions, inferenceProfileArns }) => {
      const regionCondition = { StringNotEquals: { 'aws:RequestedRegion': [...allowedRegions].sort() } };
      return [{ Sid: 'DenyRequestsOutsideAllowedRegionsWithBedrockProfiles', Effect: 'Deny', Resource: '*',
        NotAction: [...globalEndpointActions, ...invocationActions], Condition: regionCondition },
      { Sid: 'DenyBedrockInvocationOutsideAllowedRegionsWithoutProfile', Effect: 'Deny', Resource: '*', Action: invocationActions,
        Condition: { ...regionCondition, ArnNotEquals: { 'bedrock:InferenceProfileArn': [...inferenceProfileArns].sort() } } }];
    }),
  define('organization.suspend-member-account-use', { accountIds: oneOrMore(z.string().regex(/^[0-9]{12}$/)) }, globalKeys,
    'Deny most AWS requests from principals belonging to the listed member accounts.',
    'Retains Support and selected billing reads. Blocks normal workload and member recovery roles; does not close the account or stop usage charges.',
    ({ accountIds }) => [{ Sid: 'DenyListedMemberAccountUse', Effect: 'Deny', Resource: '*',
      NotAction: ['support:*', 'billing:GetBillingData', 'billing:GetBillingDetails', 'billing:ListBillingViews', 'invoicing:GetInvoicePDF', 'invoicing:ListInvoiceSummaries'],
      Condition: { StringEquals: { 'aws:PrincipalAccount': [...accountIds].sort() } } }]),
] as const;

export type AdvancedScpId = typeof advancedControls[number]['id'];
export const advancedScpIds = advancedControls.map(({ id }) => id);
