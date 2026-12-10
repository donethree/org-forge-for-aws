import { fixedDeny, type FixedScpDefinition } from './fixed-definition.js';
import type { DenyStatement } from './registry.js';

const ref = (page: string) => `https://docs.aws.amazon.com/service-authorization/latest/reference/list_${page}.html`;
const iam = ref('awsidentityandaccessmanagementiam');
const account = ref('awsaccountmanagement');
const sso = ref('awsiamidentitycenter');
const signIn = ref('awssignin');
const bedrock = ref('amazonbedrock');
const iamActions = (...actions: string[]) => actions.map((action) => `iam:${action}`);
const rootPrincipal = { ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:root' } };
const conditionKeys = 'https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html';
const chatSource = { ArnLike: { 'aws:ChatbotSourceArn': 'arn:aws:chatbot::*:*' } };

function conditional(sid: string, actions: readonly string[], condition: DenyStatement['Condition'], reference: string,
  coverage: string, limitations: string, resource = '*'): FixedScpDefinition {
  return { coverage, limitations, prerequisites: '', references: [reference], statements: [{ Sid: sid, Effect: 'Deny', Action: actions, Resource: resource, Condition: condition }] };
}

export const identityControls = {
  'identity.deny-iam-login-profile-deletion': fixedDeny('DenyIamLoginProfileDeletion', ['iam:DeleteLoginProfile'], iam,
    'Deny deleting IAM user login profiles.', 'May block removing console password access. Does not block login, password resets or access key removal.'),
  'identity.protect-iam-account-password-policy': fixedDeny('DenyIamPasswordPolicyChanges', iamActions('DeleteAccountPasswordPolicy', 'UpdateAccountPasswordPolicy'), iam,
    'Deny deleting or changing the IAM account password policy.', 'Does not set the policy, or control Identity Center or root passwords.'),
  'identity.restrict-oidc-provider-changes': fixedDeny('DenyIamOidcProviderChanges', iamActions('AddClientIDToOpenIDConnectProvider',
    'CreateOpenIDConnectProvider', 'DeleteOpenIDConnectProvider', 'RemoveClientIDFromOpenIDConnectProvider', 'UpdateOpenIDConnectProviderThumbprint'), iam,
    'Deny IAM OIDC provider creation, deletion, thumbprint and client ID changes.', 'Does not alter existing federation or role trust.'),
  'identity.restrict-saml-provider-changes': fixedDeny('DenyIamSamlProviderChanges', iamActions('CreateSAMLProvider', 'DeleteSAMLProvider', 'UpdateSAMLProvider'), iam,
    'Deny IAM SAML provider creation, deletion and updates.', 'Does not alter existing federation or role trust.'),
  'identity.deny-member-root-use': conditional('DenyMemberRootUse', ['*'], rootPrincipal, conditionKeys,
    'Deny AWS API requests made as a covered member-account root principal.', 'Also covers task-scoped AssumeRoot sessions. Does not remove credentials.'),
  'identity.deny-direct-member-root-use': conditional('DenyDirectMemberRootUse', ['*'], { ...rootPrincipal, Null: { 'aws:AssumedRoot': 'true' } }, conditionKeys,
    'Deny direct member-root requests while leaving task-scoped AssumeRoot sessions outside this deny.', 'Does not itself grant or enable a recovery session.'),
  'identity.deny-member-root-except-s3-policy-recovery': {
    coverage: 'Deny member-root requests other than S3 GetBucketPolicy, PutBucketPolicy, and DeleteBucketPolicy.',
    limitations: 'Does not grant those actions, and other attached SCPs can also deny them.', prerequisites: '', references: [conditionKeys],
    statements: [{ Sid: 'DenyMemberRootExceptS3PolicyRecovery', Effect: 'Deny', Resource: '*', Condition: rootPrincipal,
      NotAction: ['s3:DeleteBucketPolicy', 's3:GetBucketPolicy', 's3:PutBucketPolicy'] }],
  },
  'identity.deny-identity-center-account-instances': fixedDeny('DenyIdentityCenterAccountInstanceCreation', ['sso:CreateInstance'], sso,
    'Deny creating IAM Identity Center account instances.', 'Does not disable or delete existing instances.'),
  'identity.protect-identity-center-saml-providers': conditional('DenyIdentityCenterSamlProviderChanges', iamActions('DeleteSAMLProvider', 'UpdateSAMLProvider'),
    undefined, iam, 'Deny deleting or updating Identity Center-generated IAM SAML providers.',
    'Does not protect arbitrary federated providers or change existing permissions.', 'arn:aws:iam::*:saml-provider/AWSSSO_*'),
  'identity.restrict-identity-center-permission-set-writes': fixedDeny('DenyIdentityCenterPermissionSetWrites', [
    'sso:AttachCustomerManagedPolicyReferenceToPermissionSet', 'sso:AttachManagedPolicyToPermissionSet', 'sso:CreatePermissionSet',
    'sso:DeleteInlinePolicyFromPermissionSet', 'sso:DeletePermissionsBoundaryFromPermissionSet', 'sso:DeletePermissionSet',
    'sso:DetachCustomerManagedPolicyReferenceFromPermissionSet', 'sso:DetachManagedPolicyFromPermissionSet', 'sso:ProvisionPermissionSet',
    'sso:PutInlinePolicyToPermissionSet', 'sso:PutPermissionsBoundaryToPermissionSet', 'sso:UpdatePermissionSet',
  ], sso, 'Deny selected Identity Center permission-set writes and provisioning.',
  'Does not deny reads, direct account-assignment actions or tagging. Can block administration from an affected delegated-admin account.'),
  'identity.restrict-identity-store-writes': fixedDeny('DenyDirectIdentityStoreMutation', [
    'identitystore:CreateGroup', 'identitystore:CreateGroupMembership', 'identitystore:CreateUser', 'identitystore:DeleteGroup',
    'identitystore:DeleteGroupMembership', 'identitystore:DeleteUser', 'identitystore:UpdateGroup', 'identitystore:UpdateUser',
  ], ref('awsidentitystore'), 'Deny direct Identity Store user and group writes.',
  'Does not cover direct SCIM endpoint calls. Can deny administration of any instance the covered principal manages.'),
  'identity.protect-roles-anywhere-tag-keys': conditional('DenyX509PrincipalTagWrites', iamActions('CreateRole', 'CreateUser', 'TagRole', 'TagUser'),
    { 'ForAnyValue:StringEqualsIgnoreCase': { 'aws:TagKeys': [
      'x509Issuer/C', 'x509Issuer/CN', 'x509Issuer/L', 'x509Issuer/O', 'x509Issuer/OU', 'x509Issuer/ST', 'x509SAN/DNS', 'x509SAN/Name/CN',
      'x509SAN/URI', 'x509Subject/C', 'x509Subject/CN', 'x509Subject/L', 'x509Subject/O', 'x509Subject/OU', 'x509Subject/ST',
    ] } }, iam, 'Deny writing IAM user and role tags that collide with Roles Anywhere certificate attributes.',
    'Does not deny removing tags or set conditions on session tagging.'),
  'identity.deny-signin-oauth-access': fixedDeny('DenyConsoleCredentialOauthAccess', ['signin:AuthorizeOAuth2Access', 'signin:CreateOAuth2Token'], signIn,
    'Deny the AWS Sign-In OAuth authorization and token APIs.', 'Not limited to the AWS CLI; does not block browser-console authentication or revoke issued tokens.'),
  'identity.limit-configured-signin-duration': conditional('DenyConfiguredSigninOverFiveDays',
    iamActions('CreateLoginProfile', 'CreateRole', 'UpdateLoginProfile', 'UpdateRole'), { NumericGreaterThan: { 'iam:RequestSigninSessionDuration': '432000' } },
    iam, 'Deny configuring an AWS Sign-In session duration longer than five days.', 'Does not govern browser-console, STS or already-issued sessions.'),
  'identity.limit-issued-signin-duration': conditional('DenyIssuedSigninOverFiveDays', ['signin:CreateOAuth2Token'],
    { NumericGreaterThan: { 'signin:MaxSigninSessionDuration': '432000' } }, signIn,
    'Deny AWS Sign-In OAuth token requests evaluated with a session duration longer than five days.', 'Does not revoke existing tokens or govern STS sessions.'),
  'identity.require-service-credential-user-tag': conditional('DenyServiceCredentialIssuanceForUntaggedUser', ['iam:CreateServiceSpecificCredential'],
    { StringNotEquals: { 'iam:ResourceTag/ServiceSpecificCredentialAllowed': 'true' } }, iam,
    'Require tag ServiceSpecificCredentialAllowed=true on the target IAM user for service-specific credential creation.',
    'Govern who can tag users separately. Does not override the blanket credential-issuance deny or revoke existing credentials.'),
  'ai.require-bedrock-long-term-key-expiration': conditional('DenyBedrockKeyWithoutShortExpiration', ['iam:CreateServiceSpecificCredential'], {
    StringEquals: { 'iam:ServiceSpecificCredentialServiceName': 'bedrock.amazonaws.com' }, NumericGreaterThanIfExists: { 'iam:ServiceSpecificCredentialAgeDays': '30' },
  }, iam, 'Deny creating long-term Bedrock keys without an expiry or with expiry after 30 days.', 'Does not revoke or reset keys, or affect short-term bearer tokens.'),
  'ai.deny-bedrock-bearer-use': fixedDeny('DenyBedrockBearerKeyUse', ['bedrock:CallWithBearerToken', 'bedrock-mantle:CallWithBearerToken'], bedrock,
    'Deny using bearer API keys on Bedrock and Bedrock Mantle.', 'Does not block AWS IAM-signed requests or delete credentials.'),
  'ai.deny-bedrock-long-term-bearer-use': {
    coverage: 'Deny using long-term bearer API keys on Bedrock and Bedrock Mantle.',
    limitations: 'Does not deny short-term tokens, IAM-signed calls or key creation.', prerequisites: '', references: [bedrock], statements: [
      { Sid: 'DenyBedrockLongTermBearerKeyUse', Effect: 'Deny', Resource: '*', Action: ['bedrock:CallWithBearerToken'],
        Condition: { StringEquals: { 'bedrock:BearerTokenType': 'LONG_TERM' } } },
      { Sid: 'DenyBedrockMantleLongTermBearerKeyUse', Effect: 'Deny', Resource: '*', Action: ['bedrock-mantle:CallWithBearerToken'],
        Condition: { StringEquals: { 'bedrock-mantle:BearerTokenType': 'LONG_TERM' } } },
    ],
  },
  'ai.deny-bedrock-entitlement-writes': fixedDeny('DenyBedrockFoundationEntitlementWrites', ['bedrock:PutFoundationModelEntitlement'], bedrock,
    'Deny the Bedrock foundation-model entitlement write action.', 'Does not remove entitlements or deny invoking existing models.'),
  'organization.protect-account-contacts': fixedDeny('DenyAccountContactChanges', ['account:DeleteAlternateContact', 'account:PutAlternateContact', 'account:PutContactInformation'],
    account, 'Deny deleting alternate contacts and changing primary or alternate account contact information.', 'Does not govern the primary email address or account name.'),
  'organization.protect-account-primary-email': fixedDeny('DenyAccountPrimaryEmailChanges', ['account:AcceptPrimaryEmailUpdate', 'account:StartPrimaryEmailUpdate', 'iam:UpdateAccountEmailAddress'],
    account, 'Deny changing the account primary email or initiating and accepting organization-member updates.', 'Does not deny contact reads or actions by management-account principals.'),
  'organization.protect-account-name': fixedDeny('DenyAccountNameChanges', ['account:PutAccountName', 'iam:UpdateAccountName'],
    account, 'Deny changing the AWS account name.', 'Does not restrict the IAM account alias or AWS Organizations operations.'),
  'identity.protect-iam-account-alias': fixedDeny('DenyIamAccountAliasChanges', iamActions('CreateAccountAlias', 'DeleteAccountAlias'),
    iam, 'Deny creation and deletion of the IAM account alias.', 'Does not change the account name or prevent sign-in using an existing alias.'),
  'security.deny-chat-iam-permission-writes': conditional('DenyChatIamPermissionWrites', iamActions('AddUserToGroup', 'AttachGroupPolicy',
    'AttachRolePolicy', 'AttachUserPolicy', 'DeleteRolePermissionsBoundary', 'DeleteRolePolicy', 'DeleteUserPermissionsBoundary', 'DeleteUserPolicy',
    'DetachRolePolicy', 'DetachUserPolicy', 'PutGroupPolicy', 'PutRolePolicy', 'PutUserPolicy', 'SetDefaultPolicyVersion'), chatSource, conditionKeys,
    'Deny selected IAM permission changes from Amazon Q Developer chat sessions.', 'Does not govern ordinary non-chat requests or all IAM APIs.'),
  'security.deny-chat-iam-credential-writes': conditional('DenyChatIamCredentialWrites', iamActions('CreateAccessKey', 'CreateLoginProfile',
    'CreateServiceSpecificCredential', 'ResetServiceSpecificCredential', 'UpdateAccessKey'), chatSource, conditionKeys,
    'Deny selected IAM credential writes from Amazon Q Developer chat sessions.', 'Does not revoke credentials or govern non-chat requests.'),
  'security.deny-chat-role-assumption': conditional('DenyChatRoleAssumption', ['sts:AssumeRole'], chatSource, conditionKeys,
    'Deny AssumeRole calls originating from Amazon Q Developer chat sessions.', 'Does not deny the service assuming its own role or role use from other callers.'),
  'security.deny-chat-account-contact-read': conditional('DenyChatAccountContactRead', ['account:GetContactInformation'], chatSource, conditionKeys,
    'Deny reading primary account contact information from Amazon Q Developer chat sessions.', 'Does not restrict other read paths.'),
  'security.deny-chat-organizations-access': conditional('DenyChatOrganizationsAccess', ['organizations:*'], chatSource, conditionKeys,
    'Deny Organizations reads and writes from Amazon Q Developer chat sessions.', 'Does not affect other sessions or grant any non-chat rights.'),
} as const satisfies Record<string, FixedScpDefinition>;
