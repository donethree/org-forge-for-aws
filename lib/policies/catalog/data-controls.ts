import { fixedDeny, type FixedScpDefinition } from './fixed-definition.js';

const auth = 'https://docs.aws.amazon.com/service-authorization/latest/reference/';
const backup = `${auth}list_backup.html`;
const ec2 = `${auth}list_ec2.html`;
const lambda = `${auth}list_lambda.html`;
const s3 = `${auth}list_s3.html`;
const ssm = `${auth}list_ssm.html`;
const authorizationIndex = `${auth}reference_policies_actions-resources-contextkeys.html`;

const lambdaFunction = 'arn:aws:lambda:*:*:function:*';
const ssmSetting = 'arn:aws:ssm:*:*:servicesetting/';
const ssmSettingActions = ['ssm:UpdateServiceSetting', 'ssm:ResetServiceSetting'] as const;
const publicS3Grantees = ['AllUsers', 'AuthenticatedUsers'].map((group) => `*http://acs.amazonaws.com/groups/global/${group}*`);

export const dataControls = {
  'storage.restrict-backup-mutations': fixedDeny('DenyBackupMutations', [
    'backup:DeleteBackupPlan', 'backup:DeleteBackupSelection', 'backup:DeleteBackupVault',
    'backup:DeleteBackupVaultAccessPolicy', 'backup:DeleteBackupVaultNotifications', 'backup:DeleteRecoveryPoint',
    'backup:PutBackupVaultAccessPolicy', 'backup:PutBackupVaultNotifications', 'backup:UpdateBackupPlan',
    'backup:UpdateRecoveryPointLifecycle', 'backup:UpdateRegionSettings',
  ], backup, 'Deny deleting backup plans, selections, vaults and recovery points; putting or deleting vault access policies and notifications; and updating plans, recovery-point lifecycles or regional service opt-in.',
  'Does not protect Vault Lock settings, deny every native-service backup API, or guarantee retention.',
  'Review backup administration, lifecycle changes and cleanup before attaching. The tagged-deletion control is a narrower alternative.'),
  'storage.restrict-tagged-backup-deletion': {
    coverage: 'Deny DeleteBackupVault and DeleteRecoveryPoint when the target has the aws_backup_bcp_tier tag, regardless of its value.',
    limitations: 'A vault tag does not protect untagged recovery points in that vault. This does not prevent tag removal, lifecycle expiry or deletion through other services.',
    prerequisites: 'Tag each target directly where supported and independently protect the tag from removal. The blanket Backup restriction already denies both actions.',
    references: [backup, 'https://docs.aws.amazon.com/aws-backup/latest/devguide/tags-on-backups.html'],
    statements: [{ Sid: 'DenyTaggedBackupDeletion', Effect: 'Deny', Resource: '*',
      Action: ['backup:DeleteBackupVault', 'backup:DeleteRecoveryPoint'],
      Condition: { Null: { 'aws:ResourceTag/aws_backup_bcp_tier': 'false' } } }],
  },
  'storage.deny-glacier-vault-deletion': fixedDeny('DenyGlacierVaultAndArchiveDeletion',
    ['glacier:DeleteArchive', 'glacier:DeleteVault'], `${auth}list_glacier.html`,
    'Deny deleting archives and vaults through the Glacier Direct APIs.',
    'Does not cover S3 objects in Glacier storage classes, access-policy changes, or other Glacier operations.',
    'Review Glacier Direct archive and vault cleanup and migration plans.'),
  'storage.restrict-s3-public-access-block-changes': fixedDeny('DenyS3PublicAccessBlockChanges',
    ['s3:PutAccountPublicAccessBlock', 's3:PutBucketPublicAccessBlock'],
    'https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html',
    'Deny putting and deleting S3 Block Public Access settings at account and bucket level, including changes that strengthen the settings.',
    'Does not enable Block Public Access, inspect settings or cover access-point configuration.',
    'Enable the intended settings before attachment and review provisioning. An Organizations S3 policy can enforce account-level Block Public Access directly.'),
  'storage.deny-s3-public-bucket-acl-headers': {
    coverage: 'Deny PutBucketAcl requests with a public canned ACL or a grant header naming AllUsers or AuthenticatedUsers.',
    limitations: 'Header-based bucket ACL checks only; do not inspect XML ACL bodies, object ACLs, CreateBucket requests or resource policies.',
    prerequisites: 'Use S3 Block Public Access for comprehensive public-access protection.', references: [s3],
    statements: [
      { Sid: 'DenyS3PublicCannedBucketAcl', Effect: 'Deny', Resource: '*', Action: ['s3:PutBucketAcl'],
        Condition: { StringEquals: { 's3:x-amz-acl': ['public-read-write', 'public-read', 'authenticated-read'] } } },
      ...[
        ['FullControl', 'full-control'], ['Read', 'read'], ['ReadAcp', 'read-acp'], ['Write', 'write'], ['WriteAcp', 'write-acp'],
      ].map(([sidSuffix, grant]) => ({ Sid: `DenyS3PublicBucketAclGrant${sidSuffix}`, Effect: 'Deny' as const, Resource: '*',
        Action: ['s3:PutBucketAcl'], Condition: { StringLike: { [`s3:x-amz-grant-${grant}`]: publicS3Grantees } } })),
    ],
  },
  'storage.require-s3-bucket-owner-enforced': {
    coverage: 'Deny CreateBucket unless the request explicitly specifies BucketOwnerEnforced object ownership.',
    limitations: 'Treats an omitted header as a deny even though BucketOwnerEnforced is the S3 default. Does not change existing buckets or restrict ownership changes after creation.',
    prerequisites: 'Bucket creation clients must send the ownership header and be permitted to use PutBucketOwnershipControls.',
    references: [s3, 'https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateBucket.html'],
    statements: [{ Sid: 'RequireS3BucketOwnerEnforcedAtCreation', Effect: 'Deny', Resource: '*', Action: ['s3:CreateBucket'],
      Condition: { StringNotEquals: { 's3:x-amz-object-ownership': 'BucketOwnerEnforced' } } }],
  },
  'storage.require-s3-account-regional-namespace': {
    coverage: 'Deny general-purpose S3 bucket creation when the requested namespace is absent or not account-regional.',
    limitations: 'Does not rename or migrate existing buckets and does not govern S3 Express directory bucket creation.',
    prerequisites: 'Verify regional support and update provisioning to request account-regional and use the required account-and-Region bucket name suffix.',
    references: [s3, 'https://docs.aws.amazon.com/AmazonS3/latest/userguide/gpbucketnamespaces.html'],
    statements: [{ Sid: 'RequireS3AccountRegionalBucketNamespace', Effect: 'Deny', Resource: '*', Action: ['s3:CreateBucket'],
      Condition: { StringNotEqualsIfExists: { 's3:x-amz-bucket-namespace': 'account-regional' } } }],
  },
  'sharing.restrict-ram-external-shares': {
    coverage: 'Deny creating RAM shares unless external principals are explicitly disabled, enabling external principals on updates, and adding principals or resources to external-enabled shares.',
    limitations: 'Also blocks internal additions to external-enabled shares. Does not revoke existing shares, stop incoming invitations, or cover non-RAM sharing.',
    prerequisites: 'Set allowExternalPrincipals to false in creation workflows and review existing shares before attaching.',
    references: [`${auth}list_ram.html`, 'https://docs.aws.amazon.com/ram/latest/APIReference/API_CreateResourceShare.html'],
    statements: [
      { Sid: 'DenyRamCreateShareWithExternalPrincipals', Effect: 'Deny', Resource: 'arn:aws:ram:*:*:resource-share/*', Action: ['ram:CreateResourceShare'],
        Condition: { BoolIfExists: { 'ram:RequestedAllowsExternalPrincipals': 'true' } } },
      { Sid: 'DenyRamUpdateShareToAllowExternalPrincipals', Effect: 'Deny', Resource: 'arn:aws:ram:*:*:resource-share/*', Action: ['ram:UpdateResourceShare'],
        Condition: { Bool: { 'ram:RequestedAllowsExternalPrincipals': 'true' } } },
      { Sid: 'DenyRamAssociateToExternalEnabledShare', Effect: 'Deny', Resource: 'arn:aws:ram:*:*:resource-share/*',
        Action: ['ram:AssociateResourceShare'], Condition: { Bool: { 'ram:AllowsExternalPrincipals': 'true' } } },
    ],
  },
  'sharing.deny-lambda-public-grants': {
    coverage: 'Deny AddPermission on Lambda functions when the grantee is the literal wildcard principal.',
    limitations: 'Does not remove existing grants, deny named principals, govern URL authentication, or prevent exposure through other services.',
    prerequisites: 'Audit existing function policies for public grants and plan removal separately.', references: [lambda],
    statements: [{ Sid: 'DenyLambdaWildcardPrincipalGrant', Effect: 'Deny', Resource: lambdaFunction,
      Action: ['lambda:AddPermission'], Condition: { StringEquals: { 'lambda:Principal': '*' } } }],
  },
  'sharing.require-lambda-url-iam-auth': {
    coverage: 'Deny creating or updating Lambda Function URL configurations unless the authorization context specifies AWS_IAM.',
    limitations: 'Can deny updates that omit the optional AuthType. Does not fix existing URLs or make a URL network-private, and does not cover API Gateway.',
    prerequisites: 'Audit existing URLs and make deployment tooling explicitly request AWS_IAM on create and update.',
    references: [lambda, 'https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html'],
    statements: [{ Sid: 'RequireLambdaFunctionUrlIamAuth', Effect: 'Deny', Resource: lambdaFunction,
      Action: ['lambda:CreateFunctionUrlConfig', 'lambda:UpdateFunctionUrlConfig'],
      Condition: { StringNotEquals: { 'lambda:FunctionUrlAuthType': 'AWS_IAM' } } }],
  },
  'sharing.deny-ebs-public-snapshot-grants': {
    coverage: 'Deny ModifySnapshotAttribute when it adds the all group to EBS snapshot sharing permissions.',
    limitations: 'Does not deny removal of the group, private account sharing, existing public grants or public EBS-backed AMIs.',
    prerequisites: 'Audit existing public snapshots and consider setting EBS Block Public Access to block all sharing.', references: [ec2],
    statements: [{ Sid: 'DenyEbsSnapshotPublicGroupGrant', Effect: 'Deny', Resource: 'arn:aws:ec2:*::snapshot/*',
      Action: ['ec2:ModifySnapshotAttribute'], Condition: { StringEquals: { 'ec2:Add/group': 'all' } } }],
  },
  'sharing.restrict-ebs-snapshot-bpa-changes': fixedDeny('DenyEbsSnapshotPublicAccessBlockChanges',
    ['ec2:DisableSnapshotBlockPublicAccess', 'ec2:EnableSnapshotBlockPublicAccess'], ec2,
    'Deny enabling, disabling and changing the regional EBS Snapshot Block Public Access mode.',
    'Freezes the configured mode; does not set it, rewrite snapshot permissions, or govern AMIs or private sharing.',
    'Set block-all-sharing in every applicable Region before attachment, or use an EC2 declarative policy to enforce that mode.'),
  'sharing.restrict-rds-snapshot-attribute-changes': {
    coverage: 'Deny modifying DB and DB cluster snapshot attributes through the RDS sharing APIs.',
    limitations: 'No public-only request condition is available. This also blocks private sharing and removals, and does not revoke existing public access.',
    prerequisites: 'Remove unwanted shares before attachment and review whether cross-account sharing or cleanup is necessary.',
    references: [`${auth}list_rds.html`],
    statements: [
      { Sid: 'DenyRdsDbSnapshotAttributeChanges', Effect: 'Deny', Resource: 'arn:aws:rds:*:*:snapshot:*',
        Action: ['rds:ModifyDBSnapshotAttribute'] },
      { Sid: 'DenyRdsClusterSnapshotAttributeChanges', Effect: 'Deny', Resource: 'arn:aws:rds:*:*:cluster-snapshot:*',
        Action: ['rds:ModifyDBClusterSnapshotAttribute'] },
    ],
  },
  'sharing.restrict-ssm-document-public-setting': {
    coverage: 'Deny updating or resetting the regional SSM document public-sharing preference.',
    limitations: 'Does not set the preference, unshare already public documents, or prohibit direct permission changes if the preference still permits public sharing.',
    prerequisites: 'Set the preference to Disable in every applicable Region before attachment and remove unintended existing public shares.',
    references: [ssm, 'https://docs.aws.amazon.com/systems-manager/latest/userguide/documents-ssm-sharing.html#block-public-access'],
    statements: [{ Sid: 'DenySsmDocumentPublicSharingSettingChanges', Effect: 'Deny', Action: ssmSettingActions,
      Resource: `${ssmSetting}ssm/documents/console/public-sharing-permission` }],
  },
  'storage.restrict-ssm-default-host-role-setting': {
    coverage: 'Deny updating or resetting the regional default EC2 instance management role setting in Systems Manager.',
    limitations: 'Does not configure Default Host Management, change instance profiles, or protect the selected IAM role or its policies.',
    prerequisites: 'Configure the desired default host management role in every applicable Region before attachment.', references: [ssm],
    statements: [{ Sid: 'DenySsmDefaultEc2HostRoleSettingChanges', Effect: 'Deny', Action: ssmSettingActions,
      Resource: `${ssmSetting}ssm/managed-instance/default-ec2-instance-management-role` }],
  },
  'cost.restrict-billing-writes': fixedDeny('DenySelectedBillingWrites', [
    'billing:PutContractInformation', 'billing:UpdateBillingPreferences', 'billing:UpdateIAMAccessPreference',
    'invoicing:PutInvoiceEmailDeliveryPreferences', 'payments:CreatePaymentInstrument', 'payments:DeletePaymentInstrument',
    'payments:MakePayment', 'payments:UpdatePaymentPreferences', 'purchase-orders:AddPurchaseOrder', 'purchase-orders:DeletePurchaseOrder',
    'purchase-orders:ModifyPurchaseOrders', 'purchase-orders:UpdateConsoleActionSetEnforced', 'purchase-orders:UpdatePurchaseOrder',
    'purchase-orders:UpdatePurchaseOrderStatus', 'tax:BatchPutTaxRegistration', 'tax:DeleteTaxRegistration', 'tax:PutTaxInheritance',
    'tax:PutTaxInterview', 'tax:PutTaxRegistration', 'tax:UpdateExemptions',
  ], authorizationIndex, 'Deny selected writes to billing and contract preferences, invoice email delivery, payment instruments, payments, purchase orders, billing console authorization, and tax settings.',
  'Does not deny billing reads, govern account contacts or closure, apply to the management account, or cap spending.',
  'Confirm finance workflows can run outside affected member-account principals, including payment and tax updates.'),
  'cost.restrict-marketplace-subscriptions': fixedDeny('DenySelectedMarketplaceSubscriptionWrites', [
    'aws-marketplace:AcceptAgreementApprovalRequest', 'aws-marketplace:AcceptAgreementRequest', 'aws-marketplace:CancelAgreement',
    'aws-marketplace:CancelAgreementRequest', 'aws-marketplace:CreateAgreementRequest', 'aws-marketplace:RejectAgreementApprovalRequest',
    'aws-marketplace:Subscribe', 'aws-marketplace:Unsubscribe', 'aws-marketplace:UpdateAgreementApprovalRequest',
  ], `${auth}list_marketplace-agreement.html`,
  'Deny subscribing and unsubscribing, accepting or creating agreement requests, cancelling agreements or pending requests, and selected approval-request writes.',
  'Does not cancel existing subscriptions, stop billing, govern every agreement workflow, or restrict Private Marketplace administration.',
  'Confirm routes for approving, renewing or cancelling purchases outside the affected principals.'),
  'cost.restrict-private-marketplace-writes': {
    coverage: 'Deny Private Marketplace product requests and approvals or declines, plus documented Catalog API experience, procurement-policy, branding, audience and product-curation changes.',
    limitations: 'Leaves reads and unrelated Catalog change types untouched. The change-type condition applies to the Catalog API, not the Marketplace Management Portal; this is not an all-channel administration freeze.',
    prerequisites: 'Review delegated procurement administration and provide a supported path for legitimate catalog curation outside affected principals.',
    references: [`${auth}list_private-marketplace.html`, `${auth}list_marketplace-catalog.html`,
      'https://docs.aws.amazon.com/marketplace/latest/developerguide/work-with-private-marketplace.html'],
    statements: [
      { Sid: 'DenyPrivateMarketplaceProductRequestWrites', Effect: 'Deny', Resource: '*', Action: [
        'aws-marketplace:AssociateProductsWithPrivateMarketplace', 'aws-marketplace:CreatePrivateMarketplaceRequests',
        'aws-marketplace:DisassociateProductsFromPrivateMarketplace',
      ] },
      { Sid: 'DenySelectedPrivateMarketplaceCatalogChanges', Effect: 'Deny', Resource: '*', Action: ['aws-marketplace:StartChangeSet'],
        Condition: { StringEquals: { 'catalog:ChangeType': [
          'AllowProductProcurement', 'AssociateAudience', 'CreateBrandingSettings', 'CreateExperience', 'CreateProcurementPolicy',
          'DenyProductProcurement', 'DisassociateAudience', 'UpdateBrandingSettings', 'UpdateExperience', 'UpdateProcurementPolicy',
        ] } } },
    ],
  },
  'cost.restrict-capacity-reservations': fixedDeny('DenySelectedCapacityReservations', [
    'athena:CreateCapacityReservation', 'bedrock:CreateProvisionedModelThroughput', 'ec2:CreateCapacityReservation',
    'ec2:CreateCapacityReservationFleet', 'ec2:PurchaseCapacityBlock', 'glacier:PurchaseProvisionedCapacity', 'groundstation:ReserveContact',
  ], authorizationIndex,
  'Deny creating Athena and EC2 Capacity Reservations or EC2 reservation fleets, creating Bedrock provisioned throughput, buying EC2 Capacity Blocks or Glacier provisioned capacity, and reserving Ground Station contacts.',
  'Does not cancel existing capacity, block normal on-demand resource use, or cover EC2 Reserved Instances or Savings Plans.',
  'Review workloads that reserve capacity, including recovery and scheduled operations.'),
  'cost.restrict-capacity-commitments': fixedDeny('DenySavingsPlansAndSelectedReservedOfferings', [
    'cloudfront:CreateSavingsPlan', 'dynamodb:PurchaseReservedCapacityOfferings', 'elasticache:PurchaseReservedCacheNodesOffering',
    'es:PurchaseReservedElasticsearchInstanceOffering', 'es:PurchaseReservedInstanceOffering', 'mediaconnect:PurchaseOffering',
    'medialive:PurchaseOffering', 'memorydb:PurchaseReservedNodesOffering', 'rds:PurchaseReservedDBInstancesOffering',
    'redshift:AcceptReservedNodeExchange', 'redshift:PurchaseReservedNodeOffering', 'savingsplans:CreateSavingsPlan',
  ], authorizationIndex,
  'Deny creating AWS and CloudFront Savings Plans, buying the listed DynamoDB, ElastiCache, OpenSearch, MediaConnect, MediaLive, MemoryDB, RDS and Redshift offerings, and accepting Redshift reserved-node exchanges.',
  'Does not affect existing commitments, ordinary use, EC2 Reserved Instance or Dedicated Host commitments, or other services’ purchases.',
  'Verify centralized procurement can make or exchange these commitments outside affected principals.'),
  'cost.restrict-ec2-reserved-instance-resale': fixedDeny('DenyEc2ReservedInstanceListingCreation',
    ['ec2:CreateReservedInstancesListing'], ec2, 'Deny listing EC2 Reserved Instances for resale.',
    'Does not cancel existing listings, prohibit purchases or exchanges, or end reservation charges.',
    'Review whether the account uses the Reserved Instance Marketplace to sell unused reservations.'),
  'cost.restrict-service-commitments': fixedDeny('DenySelectedServiceCommitments', [
    'bedrock:CreateFoundationModelAgreement', 'devicefarm:PurchaseOffering', 'directconnect:ConfirmCustomerAgreement',
    'eks:CreateEksAnywhereSubscription', 'elemental-appliances-software:CreateOrderV1', 'elemental-appliances-software:SubmitOrderV1',
    'freertos:CreateSubscription', 'iottwinmaker:UpdatePricingPlan', 'outposts:CreateOrder', 'quicksight:Subscribe',
    'quicksight:UpdateSPICECapacityConfiguration', 'shield:CreateSubscription', 'snowball:CreateJob', 'snowball:CreateLongTermPricing',
  ], authorizationIndex,
  'Deny selected Bedrock and Direct Connect agreements, Device Farm offer purchases, EKS Anywhere, FreeRTOS, QuickSight and Shield subscriptions, QuickSight SPICE capacity updates, IoT TwinMaker pricing changes, Elemental and Outposts orders, and Snowball job and long-term pricing creation.',
  'Does not undo existing contracts or cover Marketplace, Savings Plans, domain operations, all chargeable API calls, or service variants not named here.',
  'Review legitimate procurement, security-service subscriptions, capacity configuration and migration jobs before attachment.'),
  'cost.restrict-domain-commitments': fixedDeny('DenyRoute53DomainCommitments', [
    'route53domains:AcceptDomainTransferFromAnotherAwsAccount', 'route53domains:RegisterDomain', 'route53domains:RenewDomain',
    'route53domains:TransferDomain', 'route53domains:TransferDomainToAnotherAwsAccount',
  ], `${auth}list_route53domains.html`, 'Deny Route 53 Domains registration, explicit renewal and the listed registrar and inter-account transfer operations.',
  'Does not govern hosted zones, DNS records, existing registration terms or automatic-renewal settings.',
  'Provide an explicit renewal and transfer path before attaching so domains do not expire unexpectedly.'),
  'storage.restrict-retention-lock-writes': fixedDeny('DenySelectedRetentionLockWrites', [
    'backup:PutBackupVaultLockConfiguration', 'ec2:LockSnapshot', 'glacier:CompleteVaultLock', 'rbin:LockRule',
    's3:PutBucketObjectLockConfiguration', 's3:PutObjectLegalHold', 's3:PutObjectRetention',
    's3-object-lambda:PutObjectLegalHold', 's3-object-lambda:PutObjectRetention',
  ], authorizationIndex,
  'Deny putting Backup Vault Lock configuration, locking EBS snapshots or Recycle Bin rules, completing Glacier Vault Lock, and the listed S3 Object Lock, legal-hold and retention writes.',
  'Does not require retention, guarantee immutability, or deny unlock or delete APIs not listed. Some denied writes also change or remove existing legal holds or retention settings.',
  'Confirm compliance, records-preservation and emergency retention workflows before restricting these operations.'),
} as const satisfies Record<string, FixedScpDefinition>;
