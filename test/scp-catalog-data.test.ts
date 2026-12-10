import { expect, test } from 'vitest';
import { dataControls } from '../lib/policies/catalog/data-controls.js';
import type { DenyStatement } from '../lib/policies/catalog/registry.js';

type ExpectedDeny = Omit<DenyStatement, 'Sid'>;

function deny(Action: readonly string[], Resource: string | readonly string[] = '*', Condition?: DenyStatement['Condition']): ExpectedDeny {
  return { Effect: 'Deny', Action, Resource, ...(Condition ? { Condition } : {}) };
}

const publicGrantees = [
  '*http://acs.amazonaws.com/groups/global/AllUsers*',
  '*http://acs.amazonaws.com/groups/global/AuthenticatedUsers*',
];

const expectedPolicies = {
  'storage.restrict-backup-mutations': [deny([
    'backup:DeleteBackupPlan', 'backup:DeleteBackupSelection', 'backup:DeleteBackupVault',
    'backup:DeleteBackupVaultAccessPolicy', 'backup:DeleteBackupVaultNotifications', 'backup:DeleteRecoveryPoint',
    'backup:PutBackupVaultAccessPolicy', 'backup:PutBackupVaultNotifications', 'backup:UpdateBackupPlan',
    'backup:UpdateRecoveryPointLifecycle', 'backup:UpdateRegionSettings',
  ])],
  'storage.restrict-tagged-backup-deletion': [deny(['backup:DeleteBackupVault', 'backup:DeleteRecoveryPoint'], '*', {
    Null: { 'aws:ResourceTag/aws_backup_bcp_tier': 'false' },
  })],
  'storage.deny-glacier-vault-deletion': [deny(['glacier:DeleteArchive', 'glacier:DeleteVault'])],
  'storage.restrict-s3-public-access-block-changes': [deny(['s3:PutAccountPublicAccessBlock', 's3:PutBucketPublicAccessBlock'])],
  'storage.deny-s3-public-bucket-acl-headers': [
    deny(['s3:PutBucketAcl'], '*', { StringEquals: { 's3:x-amz-acl': ['public-read-write', 'public-read', 'authenticated-read'] } }),
    deny(['s3:PutBucketAcl'], '*', { StringLike: { 's3:x-amz-grant-full-control': publicGrantees } }),
    deny(['s3:PutBucketAcl'], '*', { StringLike: { 's3:x-amz-grant-read': publicGrantees } }),
    deny(['s3:PutBucketAcl'], '*', { StringLike: { 's3:x-amz-grant-read-acp': publicGrantees } }),
    deny(['s3:PutBucketAcl'], '*', { StringLike: { 's3:x-amz-grant-write': publicGrantees } }),
    deny(['s3:PutBucketAcl'], '*', { StringLike: { 's3:x-amz-grant-write-acp': publicGrantees } }),
  ],
  'storage.require-s3-bucket-owner-enforced': [deny(['s3:CreateBucket'], '*', {
    StringNotEquals: { 's3:x-amz-object-ownership': 'BucketOwnerEnforced' },
  })],
  'storage.require-s3-account-regional-namespace': [deny(['s3:CreateBucket'], '*', {
    StringNotEqualsIfExists: { 's3:x-amz-bucket-namespace': 'account-regional' },
  })],
  'sharing.restrict-ram-external-shares': [
    deny(['ram:CreateResourceShare'], 'arn:aws:ram:*:*:resource-share/*', { BoolIfExists: { 'ram:RequestedAllowsExternalPrincipals': 'true' } }),
    deny(['ram:UpdateResourceShare'], 'arn:aws:ram:*:*:resource-share/*', { Bool: { 'ram:RequestedAllowsExternalPrincipals': 'true' } }),
    deny(['ram:AssociateResourceShare'], 'arn:aws:ram:*:*:resource-share/*', { Bool: { 'ram:AllowsExternalPrincipals': 'true' } }),
  ],
  'sharing.deny-lambda-public-grants': [deny(['lambda:AddPermission'], 'arn:aws:lambda:*:*:function:*', {
    StringEquals: { 'lambda:Principal': '*' },
  })],
  'sharing.require-lambda-url-iam-auth': [deny(['lambda:CreateFunctionUrlConfig', 'lambda:UpdateFunctionUrlConfig'], 'arn:aws:lambda:*:*:function:*', {
    StringNotEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' },
  })],
  'sharing.deny-ebs-public-snapshot-grants': [deny(['ec2:ModifySnapshotAttribute'], 'arn:aws:ec2:*::snapshot/*', {
    StringEquals: { 'ec2:Add/group': 'all' },
  })],
  'sharing.restrict-ebs-snapshot-bpa-changes': [deny(['ec2:DisableSnapshotBlockPublicAccess', 'ec2:EnableSnapshotBlockPublicAccess'])],
  'sharing.restrict-rds-snapshot-attribute-changes': [
    deny(['rds:ModifyDBSnapshotAttribute'], 'arn:aws:rds:*:*:snapshot:*'),
    deny(['rds:ModifyDBClusterSnapshotAttribute'], 'arn:aws:rds:*:*:cluster-snapshot:*'),
  ],
  'sharing.restrict-ssm-document-public-setting': [deny(['ssm:UpdateServiceSetting', 'ssm:ResetServiceSetting'],
    'arn:aws:ssm:*:*:servicesetting/ssm/documents/console/public-sharing-permission')],
  'storage.restrict-ssm-default-host-role-setting': [deny(['ssm:UpdateServiceSetting', 'ssm:ResetServiceSetting'],
    'arn:aws:ssm:*:*:servicesetting/ssm/managed-instance/default-ec2-instance-management-role')],
  'cost.restrict-billing-writes': [deny([
    'billing:PutContractInformation', 'billing:UpdateBillingPreferences', 'billing:UpdateIAMAccessPreference',
    'invoicing:PutInvoiceEmailDeliveryPreferences', 'payments:CreatePaymentInstrument', 'payments:DeletePaymentInstrument',
    'payments:MakePayment', 'payments:UpdatePaymentPreferences', 'purchase-orders:AddPurchaseOrder', 'purchase-orders:DeletePurchaseOrder',
    'purchase-orders:ModifyPurchaseOrders', 'purchase-orders:UpdateConsoleActionSetEnforced', 'purchase-orders:UpdatePurchaseOrder',
    'purchase-orders:UpdatePurchaseOrderStatus', 'tax:BatchPutTaxRegistration', 'tax:DeleteTaxRegistration', 'tax:PutTaxInheritance',
    'tax:PutTaxInterview', 'tax:PutTaxRegistration', 'tax:UpdateExemptions',
  ])],
  'cost.restrict-marketplace-subscriptions': [deny([
    'aws-marketplace:AcceptAgreementApprovalRequest', 'aws-marketplace:AcceptAgreementRequest', 'aws-marketplace:CancelAgreement',
    'aws-marketplace:CancelAgreementRequest', 'aws-marketplace:CreateAgreementRequest', 'aws-marketplace:RejectAgreementApprovalRequest',
    'aws-marketplace:Subscribe', 'aws-marketplace:Unsubscribe', 'aws-marketplace:UpdateAgreementApprovalRequest',
  ])],
  'cost.restrict-private-marketplace-writes': [
    deny(['aws-marketplace:AssociateProductsWithPrivateMarketplace', 'aws-marketplace:CreatePrivateMarketplaceRequests',
      'aws-marketplace:DisassociateProductsFromPrivateMarketplace']),
    deny(['aws-marketplace:StartChangeSet'], '*', { StringEquals: { 'catalog:ChangeType': [
      'AllowProductProcurement', 'AssociateAudience', 'CreateBrandingSettings', 'CreateExperience', 'CreateProcurementPolicy',
      'DenyProductProcurement', 'DisassociateAudience', 'UpdateBrandingSettings', 'UpdateExperience', 'UpdateProcurementPolicy',
    ] } }),
  ],
  'cost.restrict-capacity-reservations': [deny([
    'athena:CreateCapacityReservation', 'bedrock:CreateProvisionedModelThroughput', 'ec2:CreateCapacityReservation',
    'ec2:CreateCapacityReservationFleet', 'ec2:PurchaseCapacityBlock', 'glacier:PurchaseProvisionedCapacity', 'groundstation:ReserveContact',
  ])],
  'cost.restrict-capacity-commitments': [deny([
    'cloudfront:CreateSavingsPlan', 'dynamodb:PurchaseReservedCapacityOfferings', 'elasticache:PurchaseReservedCacheNodesOffering',
    'es:PurchaseReservedElasticsearchInstanceOffering', 'es:PurchaseReservedInstanceOffering', 'mediaconnect:PurchaseOffering',
    'medialive:PurchaseOffering', 'memorydb:PurchaseReservedNodesOffering', 'rds:PurchaseReservedDBInstancesOffering',
    'redshift:AcceptReservedNodeExchange', 'redshift:PurchaseReservedNodeOffering', 'savingsplans:CreateSavingsPlan',
  ])],
  'cost.restrict-ec2-reserved-instance-resale': [deny(['ec2:CreateReservedInstancesListing'])],
  'cost.restrict-service-commitments': [deny([
    'bedrock:CreateFoundationModelAgreement', 'devicefarm:PurchaseOffering', 'directconnect:ConfirmCustomerAgreement',
    'eks:CreateEksAnywhereSubscription', 'elemental-appliances-software:CreateOrderV1', 'elemental-appliances-software:SubmitOrderV1',
    'freertos:CreateSubscription', 'iottwinmaker:UpdatePricingPlan', 'outposts:CreateOrder', 'quicksight:Subscribe',
    'quicksight:UpdateSPICECapacityConfiguration', 'shield:CreateSubscription', 'snowball:CreateJob', 'snowball:CreateLongTermPricing',
  ])],
  'cost.restrict-domain-commitments': [deny([
    'route53domains:AcceptDomainTransferFromAnotherAwsAccount', 'route53domains:RegisterDomain', 'route53domains:RenewDomain',
    'route53domains:TransferDomain', 'route53domains:TransferDomainToAnotherAwsAccount',
  ])],
  'storage.restrict-retention-lock-writes': [deny([
    'backup:PutBackupVaultLockConfiguration', 'ec2:LockSnapshot', 'glacier:CompleteVaultLock', 'rbin:LockRule',
    's3:PutBucketObjectLockConfiguration', 's3:PutObjectLegalHold', 's3:PutObjectRetention',
    's3-object-lambda:PutObjectLegalHold', 's3-object-lambda:PutObjectRetention',
  ])],
} satisfies Record<keyof typeof dataControls, readonly ExpectedDeny[]>;

test.each(Object.entries(expectedPolicies))('%s emits the reviewed denies and no implicit exception', (id, expected) => {
  const { statements } = dataControls[id as keyof typeof dataControls];
  expect(statements.map(({ Sid: _sid, ...statement }) => statement)).toEqual(expected);
});

test('cost controls cover distinct operations without duplicating EC2 reservation purchase and exchange', () => {
  const actions = Object.entries(dataControls)
    .filter(([id]) => id.startsWith('cost.'))
    .flatMap(([, { statements }]) => statements.flatMap(({ Action }) => Action ?? []));
  expect(new Set(actions).size).toBe(actions.length);
  for (const existingReservedAction of [
    'ec2:AcceptReservedInstancesExchangeQuote', 'ec2:PurchaseHostReservation', 'ec2:PurchaseReservedInstancesOffering',
  ]) expect(actions).not.toContain(existingReservedAction);
});
