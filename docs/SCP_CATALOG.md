# Optional service control policies

Select built-in SCPs in `config/organization.config.ts`. No optional SCPs are enabled by default. The existing baseline and `FullAWSAccess` are not part of the catalog. SCPs restrict member principals; they don't grant permissions or constrain the management account or service-linked roles.

## Migrate and select controls

Replace `security.extraScps` with `security.scps` in existing configs. To preserve current behavior, carry over only legacy controls you have verified are attached. Values that were skipped because the baseline was adopted or guardrails were disabled would introduce new denies if copied. Add `scps: []` to every project without a selection. Both lists are required; omission and the old field fail validation. For example, these are excerpts from a larger config:

```ts
security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] },
projects: [{ key: 'payments', scps: [] /* other project fields */ }],
```

Root selections apply to the organization root and can affect foundation operations, builds, artifact access, and recovery. A project selection applies to its **whole native project OU**, including prod, beta, sandbox, and retained accounts. A repo-only OU can be empty; applying an SCP there does not affect its repository in the shared source account. A root SCP can affect that account. Inherited restrictions intersect with restrictions at a project OU; project selections cannot override root denies.

In `security.scps` or a project's `scps` list, use a string for controls without options and an object with `id` and the named fields for controls with options. For example, a project could select `scps: ['compute.require-imdsv2', { id: 'compute.restrict-instance-types', allowedInstanceTypes: ['t3.micro', 't4g.*'] }]`. In the rows below, add the example fields to the object alongside its `id` and replace the placeholders with your own values.

Where listed, `mutationPrincipalArns` is optional: omit it for no exception, or use `mutationPrincipalArns: ['arn:aws:iam::123456789012:role/SecurityMaintenance']`. Use exact IAM role ARNs, not wildcards or STS session ARNs. An exception skips only this control's deny; it neither grants permissions nor bypasses other denies.

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `deny-gpu-instances` | Root, project | Denies `ec2:RunInstances` for the legacy GPU and accelerator families. It is not a cost cap or a ban on all accelerators. [EC2 reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html) |
| `deny-unencrypted-s3-uploads` | Root, project | Requires an explicit `AES256` or `aws:kms` upload header for `s3:PutObject`. Bucket default encryption alone does not satisfy the policy; it can affect multipart uploads, DSSE-KMS, and artifact or log delivery. [S3 reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html) |
| `identity.deny-iam-user-create` | Root, project | Denies `iam:CreateUser`; it does not disable existing IAM users or revoke credentials. Provisioning workflows that create IAM users can be affected. [IAM reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html) |
| `identity.deny-long-lived-credentials` | Root, project | Denies IAM access-key and login-profile creation, administrator password resets, service-specific credential creation and reset, and uploads of SSH public keys and signing certificates. It can interrupt credential rotation. It does not revoke existing credentials or deny deletion, deactivation, reactivation, or self-service password changes. [IAM reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html) |
| `organization.restrict-region-opt-in` | Root, project | Denies `account:EnableRegion` and `account:DisableRegion` for covered principals, including covered delegated administrators. It leaves the existing Region opt-in state and status reads unchanged. It does not restrict which endpoints workloads can call. [Account Management reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsaccountmanagement.html) |
| `region.restrict-requested-regions` | Root, project | Use `{ id: 'region.restrict-requested-regions', allowedRegions: ['us-west-2'] }`. This denies API endpoint requests outside the allowlist, not a data residency guarantee. Include the home and configured deployment Regions. IAM, CloudFront, Organizations, and Route 53 global APIs are exempt; regional STS, KMS, ACM, and Route 53 Resolver are not, even when a global workflow depends on them. [AWS endpoint condition](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-requestedregion) |

### Compute and networking

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `compute.restrict-instance-types` | Root, project | Use `{ id: 'compute.restrict-instance-types', allowedInstanceTypes: ['t3.micro', 't4g.*'] }`. Limits `ec2:RunInstances` to these exact types or families; does not stop running instances or cover all launch APIs. [EC2 reference][] |
| `compute.require-imdsv2` | Root, project | Denies `ec2:RunInstances` unless the authorization context reports the metadata token setting as `required`. Does not change existing instances. [EC2 reference][] |
| `compute.deny-imdsv2-downgrade` | Root, project | Denies `ModifyInstanceMetadataOptions` with token mode `optional`; leaves account defaults and metadata settings on existing instances in place. [EC2 reference][] |
| `compute.deny-imdsv1-credentials` | Root, project | Denies API calls where `ec2:RoleDelivery` indicates role credentials obtained through IMDSv1, including from existing instances. Does not set the instance's metadata version. [EC2 reference][] |
| `compute.limit-imds-hop-count` | Root, project | Denies `RunInstances` and `ModifyInstanceMetadataOptions` when the metadata response hop limit exceeds two. Does not require a hop limit to be present. [EC2 reference][] |
| `compute.deny-serial-console-enable` | Root, project | Denies enabling account-level EC2 serial console access. Does not disable existing access. [EC2 reference][] |
| `compute.protect-ami-public-access-block` | Root, project | Denies `DisableImageBlockPublicAccess`. Does not enable AMI Block Public Access or make existing AMIs private. [EC2 reference][] |
| `cost.deny-ec2-reserved-commitments` | Root, project | Denies EC2 Reserved Instance purchases and exchanges and Dedicated Host reservation purchases. Does not affect existing commitments or other billing services. [EC2 reference][] |
| `network.deny-default-vpc-creation` | Root, project | Denies explicit default VPC and subnet creation. Does not remove defaults or prevent custom networks. [EC2 reference][] |
| `network.deny-flow-log-deletion` | Root, project | Denies deleting EC2 VPC flow log subscriptions. Does not protect their destination data. [EC2 reference][] |
| `network.restrict-nat-gateways` | Root, project | Denies `CreateNatGateway`; does not stop existing NAT gateways or block deletion or other egress paths. [EC2 reference][] |
| `network.restrict-nat-gateway-deletion` | Root, project | Denies `DeleteNatGateway`. Does not restrict creation or protect routes through an existing gateway. [EC2 reference][] |
| `network.restrict-internet-gateways` | Root, project | Denies creating internet gateways and attaching ordinary internet gateways to VPCs. Does not affect existing gateways or other public connections. [EC2 reference][] |
| `network.restrict-internet-gateway-removal` | Root, project | Denies deleting internet gateways and detaching ordinary internet gateways. Can block teardown; does not restrict creation or route changes. [EC2 reference][] |
| `network.restrict-carrier-gateways` | Root, project | Denies creating and deleting carrier gateways. Does not govern other gateways or change existing routes. [EC2 reference][] |
| `network.restrict-local-gateway-routing` | Root, project | Denies adding and removing Outposts local gateway routes and route table VPC associations. Does not deny `ModifyLocalGatewayRoute`, govern ordinary VPC route tables, or interrupt existing forwarding. [EC2 reference][] |
| `network.restrict-vpc-peering` | Root, project | Denies creating and accepting VPC peering connections. Does not remove or prevent deleting existing peers. [EC2 reference][] |
| `network.restrict-vpc-peering-removal` | Root, project | Denies deleting or rejecting VPC peers. Does not deny creating or accepting peers. [EC2 reference][] |
| `network.restrict-vpc-endpoint-admission` | Root, project | Denies accepting or rejecting VPC endpoint service connections. Does not deny other endpoint operations. [EC2 reference][] |
| `network.restrict-network-insights-paths` | Root, project | Denies creating and deleting EC2 Network Insights paths. Does not affect network forwarding. [EC2 reference][] |
| `network.restrict-vpc-management` | Root, project | Denies selected management of VPCs, subnets, routes, route tables, network ACLs, DHCP options, and managed prefix lists. Gateway and peering operations are separate controls. [EC2 reference][] |
| `network.restrict-transit-gateways` | Root, project | Denies selected Transit Gateway, attachment, route, multicast and Connect operations, including teardown. Does not interrupt existing forwarding. [EC2 reference][] |
| `network.restrict-site-to-site-vpn` | Root, project | Denies managing selected Site-to-Site VPN connections, routes, and gateways, including deletion. Does not change existing tunnels or Client VPN. [EC2 reference][] |
| `network.restrict-client-vpn` | Root, project | Denies managing Client VPN endpoints, network associations, ingress, and routes, and terminating client sessions. Does not disconnect sessions. [EC2 reference][] |
| `network.restrict-global-accelerator` | Root, project | Denies selected creation and updates for Global Accelerator resources. Does not delete accelerators or control other public endpoints. [Global Accelerator reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsglobalaccelerator.html) |
| `storage.require-ebs-encryption` | Root, project | Denies `CreateVolume` when the new EBS volume is evaluated as unencrypted. Does not modify existing volumes or cover launch-time volumes. [EC2 reference][] |
| `storage.require-ebs-encryption-at-launch` | Root, project | Denies `RunInstances` when a new EBS volume is evaluated as unencrypted. This does not cover launch template edits or other APIs. [EC2 reference][] |
| `storage.require-ebs-encryption-context-at-launch` | Root, project | Stricter alternative: denies `RunInstances` when a new EBS volume is evaluated as unencrypted **or** the encryption context is absent. Can block launches that rely on defaults. Does not affect launch-template edits or existing volumes. [EC2 reference][] |
| `storage.protect-ebs-encryption-default` | Root, project | Denies disabling the Region's EBS encryption default. Does not enable the setting or change existing volumes. [EC2 reference][] |

### IAM, Identity Center, and sign-in

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `identity.deny-iam-login-profile-deletion` | Root, project | Denies `iam:DeleteLoginProfile`, which can prevent removing console password access. Does not block sign-in, password resets, or access-key removal. [IAM reference][] |
| `identity.protect-iam-account-password-policy` | Root, project | Denies updating or deleting the IAM account password policy. Does not set the policy or govern root or Identity Center passwords. [IAM reference][] |
| `identity.protect-iam-account-alias` | Root, project | Denies creating or deleting the IAM account alias. Does not change the account name or prevent sign-in using an existing alias. [IAM reference][] |
| `identity.restrict-oidc-provider-changes` | Root, project | Denies creating and deleting IAM OIDC providers and changing their thumbprints and client IDs. Does not change existing federation or role trust policies. [IAM reference][] |
| `identity.restrict-saml-provider-changes` | Root, project | Denies creating, deleting, and updating IAM SAML providers. Does not change existing federation or role trust policies. [IAM reference][] |
| `identity.restrict-role-assumption` | Root, project | Example: `roleArns: ['arn:aws:iam::123456789012:role/protected/worker']`; optional `mutationPrincipalArns`. Denies `sts:AssumeRole` to those roles. Does not revoke existing sessions, change trust policies or govern callers outside the SCP scope. [STS reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sts.html) |
| `identity.deny-identity-center-account-instances` | Root, project | Denies `sso:CreateInstance` for IAM Identity Center account instances. Does not disable existing instances. [Identity Center reference][] |
| `identity.protect-identity-center-saml-providers` | Root, project | Denies updates and deletion for IAM SAML providers named `AWSSSO_*`. Does not protect providers outside that naming pattern or change existing permissions. [IAM reference][] |
| `identity.restrict-identity-center-permission-set-writes` | Root, project | Denies creating, updating, deleting, and provisioning permission sets and changing their attached policies, inline policies, and boundaries. Can block delegated administration; does not deny reads, direct account assignments, or tagging. [Identity Center reference][] |
| `identity.restrict-identity-store-writes` | Root, project | Denies direct Identity Store user and group creation, updates, deletion, and membership additions and removals. Does not cover direct SCIM endpoint calls. [Identity Store reference][] |
| `identity.protect-roles-anywhere-tag-keys` | Root, project | Denies setting reserved Roles Anywhere X.509 certificate-attribute tag keys on IAM users and roles, including at creation. Does not deny tag removal or session tagging. [IAM reference][] |
| `identity.require-service-credential-user-tag` | Root, project | Denies `iam:CreateServiceSpecificCredential` unless the target IAM user is tagged `ServiceSpecificCredentialAllowed=true`. Protect who can set that tag separately; it does not override another credential deny or revoke credentials. [IAM reference][] |
| `identity.deny-service-specific-credentials` | Root, project | Example: `serviceNames: ['bedrock.amazonaws.com']`. Denies `iam:CreateServiceSpecificCredential` for the listed service names only. Does not revoke existing credentials or deny issuance for other services. [IAM reference][] |
| `identity.deny-signin-oauth-access` | Root, project | Denies AWS Sign-In `AuthorizeOAuth2Access` and `CreateOAuth2Token` for all clients, not just the CLI. Does not block browser-console sign-in or revoke issued tokens. [Sign-In reference][] |
| `identity.limit-configured-signin-duration` | Root, project | Denies creating or updating IAM login profiles or roles when the requested AWS Sign-In session duration exceeds five days. Does not govern browser-console or STS duration or shorten existing sessions. [IAM reference][] |
| `identity.limit-issued-signin-duration` | Root, project | Denies AWS Sign-In `CreateOAuth2Token` when the evaluated maximum session duration exceeds five days. Does not revoke existing tokens or govern STS sessions. [Sign-In reference][] |

### Identity network restrictions and member root

For the IAM user and Identity Center network controls, configure at least one of `allowedCidrs` or `allowedVpcIds`. When both lists are supplied, a match in either is sufficient to avoid this deny. Use IPv4 or IPv6 CIDRs for public source IPs and exact VPC IDs for VPC endpoint paths. Exceptions for forwarded calls and specific data-plane APIs (for example, OpenSearch HTTP and RDS database connections) mean these controls are not a general network perimeter.

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `identity.restrict-iam-user-network` | Root, project | Example: `allowedCidrs: ['192.0.2.0/24'], allowedVpcIds: ['vpc-0123456789abcdef0']`. Denies direct API requests by IAM user principals when neither configured source matches. Can affect automation and console-dependent requests; forwarded calls and selected data-plane APIs are exempt. [AWS condition keys][] |
| `identity.restrict-identity-center-network` | Root, project | Example: `allowedCidrs: ['192.0.2.0/24'], allowedVpcIds: ['vpc-0123456789abcdef0']`. Denies direct API requests by Identity Center roles when neither configured source matches. Can affect console workflows; forwarded calls and selected data-plane APIs are exempt. [AWS condition keys][] |
| `identity.restrict-member-root-network` | Root, project | Example: `allowedCidrs: ['192.0.2.0/24']`. Denies member-root requests unless the reported public source IP matches an approved CIDR. Can block private endpoint requests or task-scoped root sessions; does not restrict sign-in itself. [AWS condition keys][] |
| `identity.deny-member-root-use` | Root, project | Denies all API requests by covered member-account root principals, including task-scoped `AssumeRoot` sessions. Does not remove root credentials. [AWS condition keys][] |
| `identity.deny-direct-member-root-use` | Root, project | Denies direct member-root API requests but leaves task-scoped `AssumeRoot` sessions outside this deny. Does not enable or grant access to a recovery session. [AWS condition keys][] |
| `identity.deny-member-root-except-s3-policy-recovery` | Root, project | Denies member-root API requests except `s3:GetBucketPolicy`, `s3:PutBucketPolicy`, and `s3:DeleteBucketPolicy`. Does not grant those actions; other denies can still block them. [AWS condition keys][] |

### Account settings and Region endpoints

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `organization.protect-account-contacts` | Root, project | Denies updating primary or alternate account contact information and deleting alternate contacts. Does not protect the primary email address or the account name. [Account Management reference][] |
| `organization.protect-account-primary-email` | Root, project | Denies starting and accepting member primary-email updates and denies `iam:UpdateAccountEmailAddress`. Does not deny contact reads or management-account operations. [Account Management reference][] |
| `organization.protect-account-name` | Root, project | Denies changing the account name through `account:PutAccountName` or `iam:UpdateAccountName`. Does not protect the IAM alias or restrict Organizations operations. [Account Management reference][] |
| `organization.suspend-member-account-use` | Root, project | Example: `accountIds: ['123456789012']`. Denies most API requests by principals belonging to the listed member accounts, including workload and member recovery roles. Exempts AWS Support and selected billing and invoice reads. Does not close accounts or stop usage charges. [AWS condition keys][] |
| `region.restrict-requested-regions-with-bedrock-profiles` | Root, project | Example: `allowedRegions: ['us-west-2'], inferenceProfileArns: ['arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.example-model-v1:0']`. Denies requests to other Region endpoints except the same global APIs as `region.restrict-requested-regions` and `bedrock:InvokeModel` or `bedrock:InvokeModelWithResponseStream` requests whose context reports an approved profile ARN. Use in place of the endpoint-only control if you need the profile exception: a deny on the same target or inherited from a parent still applies. Not a data residency guarantee. [Bedrock reference][] |

### Bedrock and Bedrock Mantle

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `ai.require-bedrock-long-term-key-expiration` | Root, project | Denies creating a `bedrock.amazonaws.com` service-specific credential without an expiration or with a lifetime over 30 days. Does not reset or revoke keys or govern short-term bearer tokens. [IAM reference][] |
| `ai.deny-bedrock-bearer-use` | Root, project | Denies `CallWithBearerToken` in both Bedrock and Bedrock Mantle. Does not block IAM-signed requests or delete keys. [Bedrock reference][] |
| `ai.deny-bedrock-long-term-bearer-use` | Root, project | Denies `CallWithBearerToken` in Bedrock and Bedrock Mantle when the service reports a `LONG_TERM` bearer token. Does not deny short-term token use, IAM-signed requests, or key creation. [Bedrock reference][] |
| `ai.deny-bedrock-entitlement-writes` | Root, project | Denies `bedrock:PutFoundationModelEntitlement`. Does not remove entitlements or deny invoking an existing model. [Bedrock reference][] |
| `ai.restrict-bedrock-models` | Root, project | Example: `modelArns: ['arn:aws:bedrock:us-west-2::foundation-model/example.model-v1:0']`. Denies `InvokeModel` and `InvokeModelWithResponseStream` except on the listed foundation-model resources. Intended for direct invocation; this deny still applies to inference profile resources even with a Region exception. Does not govern batch jobs, entitlement, or Bedrock Mantle. [Bedrock reference][] |
| `ai.restrict-bedrock-mantle-models` | Root, project | Example: `allowedModelIds: ['example-model-v1']`. Denies `bedrock-mantle:CreateInference` without an approved model ID. Does not govern other Bedrock APIs or project resources. [Bedrock Mantle reference][] |

### Security monitoring and EKS

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `security.protect-config` | Root, project | Denies selected Config recorder, rule, delivery channel, aggregation, remediation, and retention writes and deletes, including stopping recorders. Can block setup or maintenance; does not enable recording or protect delivery destinations. [Config reference][] |
| `security.protect-guardduty` | Root, project | Denies selected GuardDuty detector, filter, organization, and member changes, including archiving findings and stopping member monitoring. Can block routine triage; does not enable detection. [GuardDuty reference][] |
| `security.protect-guardduty-export` | Root, project | Denies creating, updating, and deleting GuardDuty publishing destinations. Does not configure export or protect destination buckets or keys. [GuardDuty reference][] |
| `security.restrict-guardduty-enrollment` | Root, project | Denies creating detectors and onboarding or starting monitoring for members through selected APIs. Does not disable existing detectors or stop service-managed enrollment. [GuardDuty reference][] |
| `security.protect-guardduty-threat-inputs` | Root, project | Denies creating, updating, and deleting GuardDuty IP and threat-intelligence sets. Does not change the current inputs or protect their source objects. [GuardDuty reference][] |
| `security.protect-security-hub` | Root, project | Denies selected Security Hub disablement, standards and control changes, member removal, automation deletions, and changes to aggregation and organizational configuration. Does not enable Security Hub or freeze all settings. [Security Hub reference][] |
| `security.protect-security-hub-custom-resources` | Root, project | Denies deleting custom action targets and insights. Does not freeze their updates or protect downstream action destinations. [Security Hub reference][] |
| `security.protect-macie` | Root, project | Denies disabling Macie or its organization administrator, updating Macie and member sessions, and member removal or disassociation. Does not enable Macie or manage scanning jobs. [Macie reference][] |
| `security.protect-cloudtrail` | Root, project | Example: `trailArns: ['arn:aws:cloudtrail:us-west-2:123456789012:trail/audit']`; optional `mutationPrincipalArns`. Denies deleting, stopping, updating, or changing event selectors on selected trails. Does not enable logging or protect CloudTrail Lake, the delivery bucket, or the key. [CloudTrail reference][] |
| `security.restrict-cloudtrail-creation` | Root, project | Example: `trailArns: ['arn:aws:cloudtrail:us-west-2:123456789012:trail/audit']`; optional `mutationPrincipalArns`. Denies creating trails at those exact ARNs. Does not deny modifying existing trails or creating trails with other names. [CloudTrail reference][] |
| `security.protect-access-analyzer` | Root, project | Example: `analyzerArns: ['arn:aws:access-analyzer:us-west-2:123456789012:analyzer/external-access']`; optional `mutationPrincipalArns`. Denies analyzer deletion, archive rule creation, edits, deletion and application, and finding updates. Can block triage; does not create analyzers or prevent public access. [Access Analyzer reference][] |
| `security.protect-cloudwatch-alarms` | Root, project | Example: `alarmArns: ['arn:aws:cloudwatch:us-west-2:123456789012:alarm:AuditAlarm']`; optional `mutationPrincipalArns`. Denies alarm deletion, disabling alarm actions, writing metric alarms, and setting alarm state. Does not deny `PutCompositeAlarm`. [CloudWatch reference][] |
| `security.protect-cloudwatch-dashboards` | Root, project | Example: `dashboardArns: ['arn:aws:cloudwatch::123456789012:dashboard/Audit']`; optional `mutationPrincipalArns`. Denies `PutDashboard` and `DeleteDashboards` for selected names. Does not protect the underlying metrics or logs. [CloudWatch reference][] |
| `security.protect-cloudwatch-logs` | Root, project | Example: `logGroupArns: ['arn:aws:logs:us-west-2:123456789012:log-group:/example/audit']`; optional `mutationPrincipalArns`. Denies deleting selected log groups or their streams and putting or deleting their retention policy. Does not stop expiry under existing retention. [CloudWatch Logs reference][] |
| `security.protect-eks-pod-identity-tags` | Root, project | Denies setting reserved EKS Pod Identity tag keys on IAM users and roles, including at creation. Does not deny tag removal or govern tagging sessions or EKS resources. [IAM reference][] |
| `security.require-eks-encryption-keys` | Root, project | Example: `approvedKeyArns: ['arn:aws:kms:us-west-2:123456789012:key/11111111-2222-3333-4444-555555555555']`; optional `mutationPrincipalArns`. Denies `CreateCluster` without an explicit encryption key or with any unapproved key; denies `AssociateEncryptionConfig` with any unapproved key. Does not verify key policy or change existing clusters. [EKS reference][] |

### Amazon Q Developer chat

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `security.deny-chat-iam-permission-writes` | Root, project | Denies selected IAM writes from chat sessions, including policy attachment, inline policy writes, boundary removal, user group additions, and choosing the default policy version. Does not govern non-chat requests or all IAM writes. [AWS condition keys][] |
| `security.deny-chat-iam-credential-writes` | Root, project | Denies creating or updating IAM access keys, creating login profiles, and creating or resetting service-specific credentials from chat sessions. Does not revoke credentials or govern non-chat requests. [AWS condition keys][] |
| `security.deny-chat-role-assumption` | Root, project | Denies `sts:AssumeRole` requests from chat sessions. Does not deny the service assuming its own role or other callers assuming roles. [AWS condition keys][] |
| `security.deny-chat-account-contact-read` | Root, project | Denies `account:GetContactInformation` from chat sessions. Does not restrict other contact read paths. [AWS condition keys][] |
| `security.deny-chat-organizations-access` | Root, project | Denies all Organizations API actions from chat sessions. Does not govern non-chat requests. [AWS condition keys][] |

### Storage, encryption, and retention

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `storage.protect-s3-deletion` | Root, project | Example: `bucketNames: ['example-audit-bucket']`; optional `mutationPrincipalArns`. Denies direct deletion of named S3 buckets and their bucket policies, objects, versions, and object tags. Does not stop overwrites, expiration under lifecycle rules, or calls outside the matched resource paths. [S3 reference][] |
| `storage.require-s3-bucket-owner-enforced` | Root, project | Denies `CreateBucket` unless the request explicitly specifies `BucketOwnerEnforced`. The default alone is not enough; provisioning must send the header and have `s3:PutBucketOwnershipControls` permission. Does not govern later ownership changes or existing buckets. [S3 CreateBucket reference][] |
| `storage.require-s3-account-regional-namespace` | Root, project | Denies general-purpose bucket creation if the namespace is omitted or not `account-regional`. Use the required account-and-Region bucket name suffix. Does not migrate existing buckets or govern S3 Express directory bucket creation. [S3 bucket namespaces][] |
| `storage.require-kms-deletion-window` | Root, project | Denies `ScheduleKeyDeletion` with a pending window under 30 days. Does not deny deletion scheduled for 30 days, deletion of imported material, or already scheduled deletions. [KMS reference][] |
| `storage.deny-kms-custom-key-store-deletion` | Root, project | Denies `DeleteCustomKeyStore`. Does not protect individual keys from deletion or disabling. [KMS reference][] |
| `storage.protect-kms-key-deletion` | Root, project | Example: `keyArns: ['arn:aws:kms:us-west-2:123456789012:key/11111111-2222-3333-4444-555555555555']`; optional `mutationPrincipalArns`. Denies scheduling selected keys for deletion or deleting their imported key material. Does not protect aliases, key policies, or key stores, or prevent disabling the keys. [KMS reference][] |
| `storage.protect-kms-alias-deletion` | Root, project | Example: `aliasArns: ['arn:aws:kms:us-west-2:123456789012:alias/audit']`; optional `mutationPrincipalArns`. Denies deleting selected aliases. Does not prevent alias reassignment or protect the target key. [KMS reference][] |
| `storage.restrict-backup-mutations` | Root, project | Denies deleting Backup plans, selections, vaults, and recovery points; putting or deleting vault policies and notifications; and updating plans, recovery-point lifecycles, and regional service opt-in. Does not protect Vault Lock settings, cover native-service backup APIs, or guarantee retention. [Backup reference][] |
| `storage.restrict-tagged-backup-deletion` | Root, project | Denies `DeleteBackupVault` and `DeleteRecoveryPoint` when the target has `aws_backup_bcp_tier`, regardless of its value. Tag the vault and recovery points separately where supported. Does not deny tag removal or lifecycle expiry. [Backup reference][] |
| `storage.deny-glacier-vault-deletion` | Root, project | Denies deleting Glacier Direct archives and vaults. Does not cover S3 objects in Glacier storage classes or changes to Glacier access policies. [Glacier reference][] |
| `storage.restrict-retention-lock-writes` | Root, project | Denies putting Backup Vault Lock configuration, locking EBS snapshots or Recycle Bin rules, completing Glacier Vault Lock, and putting S3 Object Lock configuration, legal holds, or retention (including the listed S3 Object Lambda writes). Can block applying new protections as well as changes to existing ones. Does not require retention or deny all unlock and delete operations. [AWS authorization reference][] |

### Public and external sharing

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `storage.restrict-s3-public-access-block-changes` | Root, project | Denies putting or deleting account and bucket Block Public Access settings, including changes that strengthen them. Set the intended state first. Does not enable Block Public Access or cover access-point settings. [S3 policy actions][] |
| `storage.deny-s3-public-bucket-acl-headers` | Root, project | Denies `PutBucketAcl` with public canned ACL headers or grant headers naming `AllUsers` or `AuthenticatedUsers`. Does not inspect XML ACL bodies, object ACLs, `CreateBucket`, or resource policies; use Block Public Access for broader protection. [S3 actions][] |
| `sharing.restrict-ram-external-shares` | Root, project | Denies RAM share creation without explicit `allowExternalPrincipals: false`, updates that enable external principals, and associations to external-enabled shares, even internal additions. Does not revoke existing shares or block incoming invitations or non-RAM sharing. [RAM reference][] |
| `sharing.deny-lambda-public-grants` | Root, project | Denies Lambda `AddPermission` with the literal wildcard principal `*`. Does not deny named principals, remove existing grants, or govern Function URL authentication. [Lambda sharing reference][] |
| `sharing.require-lambda-url-iam-auth` | Root, project | Denies creating or updating Function URL configurations unless AWS reports `AWS_IAM` auth; omitting `AuthType` can also be denied. Does not fix existing URLs, make them network-private, or govern API Gateway. [Lambda sharing reference][] |
| `sharing.deny-ebs-public-snapshot-grants` | Root, project | Denies `ModifySnapshotAttribute` that adds the `all` group. Does not remove existing public grants or block private sharing, revoking public access, or publication of EBS-backed AMIs. [EC2 actions][] |
| `sharing.restrict-ebs-snapshot-bpa-changes` | Root, project | Denies enabling, disabling, or changing EBS Snapshot Block Public Access mode. Set the intended mode in each Region first; it does not set the mode or rewrite permissions. [EC2 actions][] |
| `sharing.restrict-rds-snapshot-attribute-changes` | Root, project | Denies modifying DB and DB cluster snapshot sharing attributes. This blocks private sharing and removals too; it does not revoke existing access. [RDS reference][] |
| `sharing.restrict-ssm-document-public-setting` | Root, project | Denies updates and resets of the regional SSM document public-sharing preference. Set it to `Disable` first; the deny does not unshare existing documents or block direct permission changes if the preference permits public sharing. [Systems Manager reference][] |

### Platform resources

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `platform.protect-iam-roles` | Root, project | Example: `roleArns: ['arn:aws:iam::123456789012:role/PlatformDeploy']`; optional `mutationPrincipalArns`. Denies creating, deleting, tagging, untagging, or updating those roles, their trust, inline policies, managed policy attachments, or permissions boundaries. Does not deny assuming the roles or editing attached managed policy documents. [IAM reference][] |
| `platform.protect-iam-managed-policies` | Root, project | Example: `policyArns: ['arn:aws:iam::123456789012:policy/PlatformDeploy']`; optional `mutationPrincipalArns`. Denies deleting selected customer-managed policies and creating, deleting, or setting the default version. Does not deny attaching or detaching policies. [IAM reference][] |
| `platform.restrict-iam-policy-attachment` | Root, project | Example: `policyArns: ['arn:aws:iam::123456789012:policy/PlatformDeploy']`; optional `mutationPrincipalArns`. Denies attaching the named customer-managed policies to IAM groups, roles, or users. Does not remove existing attachments or protect policy documents. [IAM reference][] |
| `platform.protect-cloudformation-stacks` | Root, project | Example: `stackArns: ['arn:aws:cloudformation:us-west-2:123456789012:stack/Platform/11111111-2222-3333-4444-555555555555']`; optional `mutationPrincipalArns`. Denies updates, deletion, stack policy and termination-protection writes, and change-set creation, deletion, and execution for selected stack IDs. Does not cover replacement stacks by name or direct changes to stack resources. [CloudFormation reference][] |
| `platform.restrict-cloudformation-stack-creation` | Root, project | Example: `stackNames: ['Platform']`; optional `mutationPrincipalArns`. Denies `CreateStack` and `CreateChangeSet` for those names in covered accounts and Regions, including creating change sets for existing stacks of those names. Does not deny other actions on existing stacks. [CloudFormation reference][] |
| `platform.protect-cloudformation-stacksets` | Root, project | Example: `stackSetArns: ['arn:aws:cloudformation:us-west-2:123456789012:stackset/Platform:11111111-2222-3333-4444-555555555555']`; optional `mutationPrincipalArns`. Denies updating or deleting selected StackSets, stopping their operations, and creating, updating, or deleting their instances. Does not prevent direct operations on member stacks. [CloudFormation reference][] |
| `platform.deny-stackset-creation` | Root, project | Denies `CreateStackSet` at account scope, not by StackSet name. Does not affect operations on existing StackSets or ordinary stacks. [CloudFormation reference][] |
| `platform.protect-route53-zones` | Root, project | Example: `hostedZoneIds: ['Z0123456789ABC']`; optional `mutationPrincipalArns`. Denies deleting selected hosted zones, their DNSSEC key-signing keys, record-set protections, and VPC association authorizations. Does not protect the DNS records themselves. [Route 53 reference][] |
| `platform.deny-route53-record-deletion` | Root, project | Example: `hostedZoneIds: ['Z0123456789ABC']`; optional `mutationPrincipalArns`. Denies a whole record-set change batch for those zones if any action is `DELETE`. Does not prevent `UPSERT` from replacing records. [Route 53 reference][] |
| `platform.protect-route53-domain-settings` | Root, project | Denies domain contact and privacy updates, nameserver updates, transfers to Route 53, and requests to transfer to another AWS account. Does not deny retrieving credentials to transfer out to another registrar or changing hosted-zone records. [Route 53 Domains reference][] |
| `platform.protect-sns-topics` | Root, project | Example: `topicArns: ['arn:aws:sns:us-west-2:123456789012:audit-alerts']`; optional `mutationPrincipalArns`. Denies topic creation, deletion, permission changes, and attribute writes. Can block idempotent creates; does not restrict publishing or subscription settings. [SNS reference][] |
| `platform.protect-lambda-functions` | Root, project | Example: `functionArns: ['arn:aws:lambda:us-west-2:123456789012:function:AuditHandler']`; optional `mutationPrincipalArns`. Denies creating or deleting functions and changing code, configuration, permissions, or reserved concurrency. The match includes qualified function ARNs; does not deny invocation or protect all related resources. [Lambda reference][] |
| `platform.deny-lambda-event-source-creation` | Root, project | Example: `functionArns: ['arn:aws:lambda:us-west-2:123456789012:function:AuditHandler']`; optional `mutationPrincipalArns`. Denies creating event-source mappings whose target is a selected function, including qualified ARNs. Does not disable or protect existing mappings. [Lambda reference][] |
| `platform.protect-lambda-event-source-mappings` | Root, project | Example: `mappingArns: ['arn:aws:lambda:us-west-2:123456789012:event-source-mapping:11111111-2222-3333-4444-555555555555']`; optional `mutationPrincipalArns`. Denies updating or deleting selected event-source mappings. Does not deny new mappings, invocation, or operations on the source. [Lambda reference][] |
| `platform.deny-cloudhsm-deletion` | Root, project | Denies `cloudhsm:DeleteHsm`, which removes individual HSMs. Does not protect clusters or backups. [CloudHSM reference][] |
| `platform.protect-cloudhsm-clusters` | Root, project | Example: `clusterArns: ['arn:aws:cloudhsm:us-west-2:123456789012:cluster/cluster-0123example']`; optional `mutationPrincipalArns`. Denies deleting selected clusters. Does not protect backups or prevent removing individual HSMs. [CloudHSM reference][] |
| `platform.protect-cloudhsm-backups` | Root, project | Example: `backupArns: ['arn:aws:cloudhsm:us-west-2:123456789012:backup/backup-0123example']`; optional `mutationPrincipalArns`. Denies deleting selected backups or their resource policies. Does not stop retention expiry. [CloudHSM reference][] |
| `storage.restrict-ssm-default-host-role-setting` | Root, project | Denies updating or resetting the regional Systems Manager default EC2 instance management role setting. Does not configure Default Host Management, change instance profiles, or protect the role or its policies. [Systems Manager reference][] |

### Procurement and billing

These controls deny selected API operations, not spending itself. Keep a path for legitimate purchases, renewals, cancellations, and other finance operations outside the affected principals.

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `cost.restrict-billing-writes` | Root, project | Denies selected billing, contract, invoice email, payment, purchase-order, billing console access, and tax writes. Does not deny billing reads, control costs, or govern account contact information or closure. [AWS authorization reference][] |
| `cost.restrict-marketplace-subscriptions` | Root, project | Denies subscribing and unsubscribing, creating or accepting agreement requests, cancelling agreements or requests, and selected approval-request writes. Does not cancel existing subscriptions, stop charges, or restrict Private Marketplace administration. [Marketplace Agreements reference][] |
| `cost.restrict-private-marketplace-writes` | Root, project | Denies product requests and approvals or declines, plus selected Catalog API experience, procurement policy, branding, audience, and product-curation changes. Does not deny reads or unrelated change types; the Catalog change-type check does not cover all Marketplace Management Portal actions. [Private Marketplace reference][] |
| `cost.restrict-capacity-reservations` | Root, project | Denies creating Athena and EC2 capacity reservations and EC2 reservation fleets, creating Bedrock provisioned throughput, purchasing EC2 Capacity Blocks or Glacier provisioned capacity, and reserving Ground Station contacts. Does not cancel reservations or cover on-demand use, Reserved Instances, or Savings Plans. [AWS authorization reference][] |
| `cost.restrict-capacity-commitments` | Root, project | Denies AWS and CloudFront Savings Plan creation, selected reserved purchases in DynamoDB, ElastiCache, OpenSearch, MediaConnect, MediaLive, MemoryDB, RDS, and Redshift, and Redshift reserved-node exchanges. Does not undo existing commitments or cover EC2 Reserved Instance or Dedicated Host purchases. [AWS authorization reference][] |
| `cost.restrict-ec2-reserved-instance-resale` | Root, project | Denies creating EC2 Reserved Instance resale listings. Does not cancel existing listings or prohibit purchases or exchanges. [EC2 actions][] |
| `cost.restrict-service-commitments` | Root, project | Denies selected Bedrock and Direct Connect agreements, Device Farm purchases, EKS Anywhere, FreeRTOS, QuickSight, and Shield subscriptions, QuickSight SPICE capacity changes, IoT TwinMaker pricing changes, Elemental and Outposts orders, and Snowball job and long-term pricing creation. Does not undo existing contracts or cover every chargeable action. [AWS authorization reference][] |
| `cost.restrict-domain-commitments` | Root, project | Denies Route 53 Domains registration, explicit renewal, transfers to Route 53 or to another AWS account, and acceptance of inter-account transfers. Does not change existing registration terms, auto-renewal settings, hosted zones, or records. [Domain commitments reference][] |

[AWS condition keys]: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html
[AWS authorization reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/reference_policies_actions-resources-contextkeys.html
[Access Analyzer reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsiamaccessanalyzer.html
[Account Management reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsaccountmanagement.html
[Backup reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_backup.html
[Bedrock reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonbedrock.html
[Bedrock Mantle reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_bedrock-mantle.html
[CloudFormation reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html
[CloudHSM reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudhsm.html
[CloudTrail reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudtrail.html
[CloudWatch reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatch.html
[CloudWatch Logs reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html
[Config reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsconfig.html
[Domain commitments reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_route53domains.html
[EC2 actions]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html
[EC2 reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html
[EKS reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonelastickubernetesservice.html
[Glacier reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_glacier.html
[GuardDuty reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonguardduty.html
[IAM reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html
[Identity Center reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsiamidentitycenter.html
[Identity Store reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentitystore.html
[KMS reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awskeymanagementservice.html
[Lambda reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awslambda.html
[Lambda sharing reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html
[Macie reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonmacie.html
[Marketplace Agreements reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_marketplace-agreement.html
[Private Marketplace reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_private-marketplace.html
[RAM reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_ram.html
[RDS reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_rds.html
[Route 53 reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonroute53.html
[Route 53 Domains reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonroute53domains.html
[S3 actions]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_s3.html
[S3 bucket namespaces]: https://docs.aws.amazon.com/AmazonS3/latest/userguide/gpbucketnamespaces.html
[S3 CreateBucket reference]: https://docs.aws.amazon.com/AmazonS3/latest/API/API_CreateBucket.html
[S3 policy actions]: https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html
[S3 reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html
[Security Hub reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awssecurityhub.html
[Sign-In reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_awssignin.html
[SNS reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonsns.html
[Systems Manager reference]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html

### Catalog boundaries

These selections are SCP denies on covered callers, not resource control policies (RCPs), declarative policies, or other non-SCP policy types. A caller-side deny is not an inbound-only resource protection against outside principals. The catalog deliberately omits whole-service compliance allowlists and does not substitute unsupported condition keys for a check the service cannot make; for example, the RDS snapshot control denies both public and private attribute changes rather than claiming to detect public sharing only.

Use `scpGuardrails: true` when selecting controls. `requireReviewForSCPChanges: false` does not bypass the existing approval. The catalog does not accept raw policy JSON or per-environment settings.

## Apply, change, or clear a selection

1. For an existing installation, have the management operator update the native `OrgForgeBootstrapStack` role policy for `OrgForgeDeploymentRole` to include read-only `organizations:ListPoliciesForTarget`. The current management bootstrap template includes it. This read is needed even for an unchanged legacy attachment; it adds no new trust or policy mutation authority.
2. Reconcile the baseline and affected topology first. For a newly configured project, start with `scps: []`; select controls in a separate revision after the OU exists.
3. Review the source revision via the existing `ApproveFoundation` step. There is no SCP preview or additional approval. Reconcile verifies exact native targets, membership, policy ownership and attachment capacity before writing changes. See its normal logs for failure details. Standalone `phase2` cannot attach, update, or detach optional policies.
4. To remove an optional deny, delete its selection and approve the revision. Clearing a project's list before removing the project requires its own revision. Reconcile detaches unused optional policies without deleting or replacing their physical resources. It does not detach unmanaged policies. A previously unused slot can be reused for future selections.

Direct attachment limits include the baseline, `FullAWSAccess`, and manually managed policies. An update can fail capacity checking even if the final count fits, because AWS may attach before detaching. Do not use an out-of-band name match as recovery evidence. See [Recovery](RECOVERY.md#optional-scp-drift-or-interrupted-reconcile).
