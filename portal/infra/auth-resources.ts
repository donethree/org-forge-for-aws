import {
  CfnOutput,
  CfnParameter,
  Duration,
  RemovalPolicy,
  type Stack,
} from 'aws-cdk-lib';
import {
  AttributeType,
  BillingMode,
  Table,
  TableEncryption,
} from 'aws-cdk-lib/aws-dynamodb';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import {
  directoryIdPattern,
  identityRegionPattern,
  identityStorePattern,
  instanceArnPattern,
  permissionSetArnPattern,
} from '../auth/entitlements.js';
import type { PortalFunctionInputs } from '../packages/common/constructs/src/app/apis/portal-api.js';

export function portalAuthResources(
  stack: Stack,
  python: PortalFunctionInputs,
  active: boolean,
) {
  const parameter = (
    id: string,
    description: string,
    allowedPattern?: string,
    maxLength?: number,
  ) =>
    new CfnParameter(stack, id, {
      type: 'String',
      description,
      allowedPattern,
      maxLength,
      minLength: 1,
    }).valueAsString;
  const authCode = Code.fromBucket(
    Bucket.fromBucketName(
      stack,
      'AuthLambdaAssetSource',
      parameter('AuthLambdaAssetBucket', 'Artifact bucket in the home Region.'),
    ),
    parameter(
      'AuthLambdaAssetKey',
      'Approved prebuilt Node.js auth ZIP object key.',
    ),
    parameter(
      'AuthLambdaAssetObjectVersion',
      'Immutable version of the approved auth ZIP.',
    ),
  );
  const table = new Table(stack, 'PortalAuthState', {
    partitionKey: { name: 'pk', type: AttributeType.STRING },
    timeToLiveAttribute: 'expiresAt',
    billingMode: BillingMode.PAY_PER_REQUEST,
    encryption: TableEncryption.AWS_MANAGED,
    removalPolicy: RemovalPolicy.RETAIN,
  });
  const audience = `urn:org-forge:portal:${stack.account}:${stack.region}`;
  new CfnOutput(stack, 'SamlAudience', { value: audience });

  const scope = active
    ? {
        identityStore: parameter(
          'PortalIdentityStoreId',
          'Verified Identity Center IdentityStoreId.',
          identityStorePattern,
        ),
        identityStoreOwner: parameter(
          'PortalIdentityStoreOwnerAccountId',
          'Verified account owning the Identity Store.',
          '^[0-9]{12}$',
        ),
        identityRegion: parameter(
          'PortalIdentityCenterRegion',
          'Verified Identity Center primary Region, independent of home Region.',
          identityRegionPattern,
        ),
        instance: parameter(
          'PortalSsoInstanceArn',
          'Verified organization Identity Center instance ARN owning the permission set.',
          instanceArnPattern,
        ),
        group: parameter(
          'PortalOrgAdminsGroupId',
          'Verified ID of the owned OrgAdmins group.',
          directoryIdPattern,
        ),
        permissionSet: parameter(
          'PortalOrganizationAdminArn',
          'Verified owned OrganizationAdmin permission set ARN.',
          permissionSetArnPattern,
        ),
      }
    : undefined;
  const admissionEnv: Record<string, string> = {
    ...python.environment,
    ...(scope
      ? {
          PORTAL_STATE_TABLE: table.tableName,
          PORTAL_IDENTITY_STORE_ID: scope.identityStore,
          PORTAL_IDENTITY_CENTER_REGION: scope.identityRegion,
          PORTAL_SSO_INSTANCE_ARN: scope.instance,
          PORTAL_ORG_ADMINS_GROUP_ID: scope.group,
          PORTAL_ORGANIZATION_ADMIN_ARN: scope.permissionSet,
          PORTAL_ORG_INFRA_ACCOUNT: stack.account,
        }
      : {}),
  };
  const samlEnv: Record<string, string> = active
    ? {
        PORTAL_SAML_AUDIENCE: audience,
        PORTAL_SAML_ACS_URL: parameter(
          'PortalSamlAcsUrl',
          'Exact ACS URL registered with the approved SAML app. Must match the selected canonical phase.',
          '^https://[a-z0-9.-]+/auth/saml/acs$',
          276,
        ),
        PORTAL_SAML_ISSUER: parameter(
          'PortalSamlIssuer',
          'Exact issuer entity ID from the approved IdP metadata.',
          '^(?:https://|urn:)[!-~]{1,512}$',
          520,
        ),
        PORTAL_SAML_ENTRY_POINT: parameter(
          'PortalSamlEntryPoint',
          'Exact HTTPS redirect SSO endpoint from the approved IdP metadata.',
          '^https://[^?#]+$',
          512,
        ),
        PORTAL_SAML_CERTS: parameter(
          'PortalSamlSigningCertificates',
          'One or two base64 DER X.509 certificates from the approved IdP metadata, comma-separated for rotation.',
          '^[A-Za-z0-9+/]+={0,2}(?:,[A-Za-z0-9+/]+={0,2})?$',
          2900,
        ),
        PORTAL_SAML_SUBJECT_ATTRIBUTE: parameter(
          'PortalSamlSubjectAttribute',
          'Exact signed assertion attribute carrying the authoritative Identity Store userName.',
          '^[A-Za-z][A-Za-z0-9_.:-]{0,127}$',
        ),
      }
    : {};
  const origin = new Function(stack, 'PortalOriginAuthorizerFunction', {
    ...python,
    runtime: Runtime.PYTHON_3_14,
    handler: 'portal_api.authorizer.origin_handler',
    timeout: Duration.seconds(10),
  });
  const session = new Function(stack, 'PortalApiAuthorizerFunction', {
    code: authCode,
    environment: admissionEnv,
    runtime: Runtime.NODEJS_22_X,
    handler: 'index.sessionAuthorizer',
    timeout: Duration.seconds(15),
  });
  const authHandler = new Function(stack, 'PortalAuthRouterHandler', {
    code: authCode,
    environment: { ...admissionEnv, ...samlEnv },
    runtime: Runtime.NODEJS_22_X,
    handler: 'index.authHandler',
    timeout: Duration.seconds(25),
  });

  if (scope) {
    const identityStoreArn = `arn:aws:identitystore::${scope.identityStoreOwner}:identitystore/${scope.identityStore}`;
    const directoryUsers = 'arn:aws:identitystore:::user/*'; // User IDs aren't known before sign-in.
    const conditions = {
      StringEquals: { 'aws:RequestedRegion': scope.identityRegion },
    };
    const assignment = new PolicyStatement({
      actions: ['sso:ListAccountAssignments'],
      conditions,
      resources: [
        `arn:aws:sso:::account/${stack.account}`,
        scope.instance,
        scope.permissionSet,
      ],
    });
    const membership = new PolicyStatement({
      actions: ['identitystore:GetGroupMembershipId'],
      conditions,
      resources: [
        identityStoreArn,
        `arn:aws:identitystore:::group/${scope.group}`,
        directoryUsers,
        'arn:aws:identitystore:::membership/*',
      ],
    });
    for (const handler of [authHandler, session]) {
      handler.addToRolePolicy(assignment);
      handler.addToRolePolicy(membership);
    }
    authHandler.addToRolePolicy(
      new PolicyStatement({
        actions: ['identitystore:GetUserId'],
        conditions,
        resources: [identityStoreArn, directoryUsers],
      }),
    );
    authHandler.addToRolePolicy(
      new PolicyStatement({
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:DeleteItem',
        ],
        resources: [table.tableArn],
      }),
    );
    session.addToRolePolicy(
      new PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [table.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['session#*'] },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
      }),
    );
  }

  return {
    authorizers: { origin, session },
    authHandler,
    identityStoreId: scope?.identityStore,
  };
}
