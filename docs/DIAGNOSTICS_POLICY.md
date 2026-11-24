# OrgForgeDiagnostics policy reference

`OrgForgeDiagnostics` is an opt-in, custom read-only permission set with one-hour
account sessions and no managed-policy attachments, enabled with
`identity.permissions.diagnostics.enabled`. For enablement, enrollment,
SSO profiles and disabling access, follow
[Getting started](GETTING_STARTED.md#read-only-diagnostics).

Local diagnostics profiles are configured separately with
`pnpm profiles setup --org-debug` after administrator setup and diagnostics
deployment/enrollment. Its default SSO session is `management-debug`, distinct
from administrator `management-sso`. Sign in as the diagnostics user using the
printed device-code URL in an isolated browser profile/private window; no global
logout or IAM changes are performed. `pnpm profiles setup --org` configures only
administrator profiles and preserves the prerequisite BootstrapAdministrator role.

The deterministic [policy builder](../lib/access/diagnostics-policy.ts) defines
policy version **2**. It deliberately does not use AWS `ReadOnlyAccess`. The
exact action inventory below is the capability boundary, not a promise that an
API succeeds in accounts where its service forbids the operation.

## Actions and resource boundaries

In this table, **local** means the account of the SSO role session. Allows require
`aws:ResourceAccount` to equal `${aws:PrincipalAccount}`, with an explicit Deny
on mismatched or missing resource-owner context. Regional metadata resources
cover that account across regions; there is no blanket region deny that breaks
global IAM, Organizations or SSO endpoints. **Installation** means the verified
organization ID, management account, Identity Center instance and identity store.

| Capability | Exact IAM actions | Resources |
| --- | --- | --- |
| Caller identity | `sts:GetCallerIdentity` | `*`; this is identity lookup, not role assumption. |
| Stack metadata | `cloudformation:ListStacks` | `*`. |
| Stack inspection | `cloudformation:DescribeStacks`, `cloudformation:DescribeStackEvents`, `cloudformation:ListStackResources`, `cloudformation:GetTemplate`, `cloudformation:DescribeChangeSet`, `cloudformation:ListChangeSets` | Local `stack/*/*` ARNs. Change-set reads authorize against the stack, not a guessed change-set ARN. Use a specific stack for scoped inspection. |
| Pipeline list | `codepipeline:ListPipelines` | `*`. |
| Pipeline metadata/status | `codepipeline:GetPipeline`, `codepipeline:GetPipelineState`, `codepipeline:GetPipelineExecution`, `codepipeline:ListPipelineExecutions`, `codepipeline:ListActionExecutions` | Local pipeline ARNs. No approvals or execution controls. |
| Build list | `codebuild:ListProjects` | `*`. |
| Build configuration/status | `codebuild:BatchGetProjects`, `codebuild:ListBuildsForProject`, `codebuild:BatchGetBuilds`, `codebuild:BatchGetBuildBatches` | Local `project/*` ARNs, including individual/batch read authorization; not build ARNs. No build controls. |
| EventBridge lists | `events:ListEventBuses`, `events:ListRules` | `*`; ListRules does not support resource-level scope. |
| EventBridge wiring | `events:DescribeEventBus`, `events:DescribeRule`, `events:ListTargetsByRule`, `events:ListTagsForResource` | Local `event-bus/*` and `rule/*` ARNs, covering default and custom buses. |
| IAM lists | `iam:ListRoles`, `iam:ListPolicies` | `*`. |
| IAM role metadata | `iam:GetRole`, `iam:ListRolePolicies`, `iam:GetRolePolicy`, `iam:ListAttachedRolePolicies` | Local `role/*` ARNs, including paths. |
| IAM policy metadata | `iam:GetPolicy`, `iam:GetPolicyVersion` | Local `policy/*` and public AWS-managed `arn:aws:iam::aws:policy/*` ARNs. |
| Organization lists | `organizations:DescribeOrganization`, `organizations:ListRoots`, `organizations:ListAccounts`, `organizations:ListPolicies`, `organizations:ListDelegatedAdministrators` | `*`; caller/service authorization still applies, often management-only. |
| Organization inventory | `organizations:DescribeAccount`, `organizations:ListParents`, `organizations:ListChildren`, `organizations:ListOrganizationalUnitsForParent`, `organizations:ListAccountsForParent`, `organizations:DescribeOrganizationalUnit`, `organizations:DescribePolicy`, `organizations:ListPoliciesForTarget`, `organizations:ListTargetsForPolicy`, `organizations:ListTagsForResource` | Installation's management-account Organizations account/OU/root/policy/resource-policy ARNs; AWS-managed organization policies also readable. |
| Identity Center discovery | `sso:ListInstances` | `*`. |
| Permission sets/assignments | `sso:ListPermissionSets`, `sso:DescribePermissionSet`, `sso:GetInlinePolicyForPermissionSet`, `sso:ListManagedPoliciesInPermissionSet`, `sso:ListAccountsForProvisionedPermissionSet`, `sso:ListAccountAssignments` | Exact installed instance, its `permissionSet/<instance-id>/*` ARNs and `account/${aws:PrincipalAccount}`. Includes dependent resources required by SSO; assignment inspection targets the selected account. |
| Identity Store group metadata | `identitystore:ListGroups`, `identitystore:DescribeGroup`, `identitystore:GetGroupId` | Exact installation identity-store ARN and required `identitystore:::group/*` ARNs. Each API requires authorization on both the target Identitystore and its dependent Group/AllGroups resources. No users or membership enumeration. |
| Repository list | `codecommit:ListRepositories` | `*`. |
| Repository metadata | `codecommit:GetRepository`, `codecommit:ListBranches`, `codecommit:GetBranch` | Local repository ARNs. No commits, diffs, files, blobs or Git access. |
| KMS metadata | `kms:ListAliases`, `kms:DescribeKey` | ListAliases requires `*`; DescribeKey uses local `key/*` ARNs. No decryption or key material. |
| Bucket metadata | `s3:GetBucketLocation`, `s3:GetEncryptionConfiguration`, `s3:GetBucketVersioning` | Bucket ARNs with `s3:ResourceAccount` equal to the current principal account. No object contents or object-key listing. |
| ECR metadata | `ecr:DescribeRepositories`, `ecr:GetRepositoryPolicy` | Local `repository/*` ARNs. No auth tokens, image layers or image retrieval. |
| Log-group metadata | `logs:DescribeLogGroups` | `*`; metadata only, not arbitrary log contents. |
| Organization-pipeline logs | `logs:DescribeLogStreams`, `logs:GetLogEvents` | Exact proven pipeline groups in org-infra's home region. Each group uses `arn:aws:logs:<region>:<org-infra-id>:log-group:<exact-name>:*`. |
| Registered project pipeline build/deployment logs | `logs:DescribeLogStreams`, `logs:GetLogEvents` | Exact proven CodeBuild groups in each registered hosting account/region; current principal must belong to that account. No runtime/application group wildcard. |

`GetBucketEncryption` is the CLI/API operation name; its IAM permission is
**`s3:GetEncryptionConfiguration`**, not `s3:GetBucketEncryption`.

Resources are grouped into compact service/type-specific ARN unions. An action
still requires its documented resource type: for example, GetRole uses role
resources, not a policy ARN that happens to be in the union. SSO and Identity Store
operations requiring multiple resource authorizations include all those resources.
Resource-less list APIs inherently provide broad authorized enumeration; this
policy does not advertise object-level isolation for them.

IAM variables cannot appear in an ARN's account field. Local account patterns
therefore match twelve-character account IDs, with the owner enforced by the
conditions above. The `aws` namespace for public AWS-managed IAM policies is a
separate exact exception for GetPolicy/GetPolicyVersion, not a general foreign
account exception. The SSO `account/${aws:PrincipalAccount}` pattern is valid:
its variable is in the resource path after the fifth colon.

## Deny protections

- A global explicit **Deny / NotAction** contains the exact approved inventory,
  with `Resource: '*'`. A resource policy cannot grant an unlisted operation.
- A second **Deny / NotAction / NotResource** exempts only the exact resource-less
  enumeration APIs and denies other operations outside the approved ARN union.
  Distinct service/resource-type namespaces let this complement the scoped allows
  without repeating every action for every service. It also fences log reads
  outside the exact proven groups, even if another resource policy grants access.
- Bucket metadata has both an owner condition on its Allow and an explicit Deny
  when `s3:ResourceAccount` differs from the principal account or is missing.
- Local metadata similarly requires matching `aws:ResourceAccount`. A wildcard
  **Deny** on local resource ARNs protects against external resource-policy grants
  and missing owner context; no wildcard action is granted.
- Log content reads also require `aws:ResourceAccount` to equal the current
  principal account, with an explicit Deny for missing/mismatched ownership. A
  project's diagnostics session cannot read another account's approved logs.
- Identity Store group APIs require the exact target store's authorization in
  addition to the group resource. A foreign store fails the resource fence even
  with a resource-based grant. The policy does not require
  `identitystore:IdentityStoreArn`: that key describes an identity-enhanced STS
  session assertion, not the target store, and ordinary SSO profiles do not set it.
- With no approved log groups, both stream/message actions are explicitly denied
  on all resources. Successful enablement requires proven log scope before mutation.

The log group's trailing `:*` is the IAM policy ARN form documented by CloudWatch
Logs. It also matches that exact group's `:log-stream:<stream-name>` resources
for GetLogEvents. The separator is significant: `group:Synth:*` does not match
`group:Synth2:*`. No wildcard is allowed in a discovered group name. Only the
two listed log actions are granted; there is no query-start, unmask or export.

## Log evidence and lifecycle

F[ORG]E validates the installed `OrganizationPipelineStack` name, stack ARN,
installation tag, complete status and pipeline identity. It reads physical
CodeBuild project IDs for default `/aws/codebuild/<physical-name>` groups.
Explicit `LogsConfig.CloudWatchLogs.GroupName` strings are supported; disabled,
S3-only, unresolved or unknown logging configurations fail closed. No build project
or log group is renamed or created to grant access.

Optional project `pipelineDiagnostics` registrations identify already-installed
pipeline names and their actual owning CloudFormation stack. Account selectors
refer only to source or an enabled environment of the same project; IDs come from
active native inventory. Before changing diagnostics ownership, the organization
pipeline verifies the actual pipeline resource, same-account/region CodeBuild
actions and build-project physical resources in that stack/nested lineage. Actual
CodeBuild metadata resolves enabled default or exact custom CloudWatch groups;
custom groups must be owned/dedicated, never shared with runtime workloads.
Conflicting project/installation tags, missing/unhealthy ownership, remote build
actions and unproven logging configurations stop discovery before writes.

Cross-account CloudFormation deployment actions remain inspectable through the
hosting pipeline's metadata; this does not grant destination workload log access.
Registration attests dedicated build output: metadata cannot prove what arbitrary
build code writes. Builds may print application data or secrets, so restrict
diagnostics membership and treat their output as sensitive.

[Organization helpers](ORG_ACCOUNT_ACCESS.md#pipeline-status-and-builddeployment-logs) and
[project helpers](PROJECT_ACCOUNT_ACCESS.md#pipeline-status-and-builddeployment-logs) choose
diagnostics profiles automatically, bind logs to the selected execution/build or
batch-child IDs, and intersect current proven groups with the installed permission
set's exact inline-policy resources. Inspection can use proven installed physical
identities during an update/rollback, but cannot create grants. A changed log group
requires a normal reviewed organization pipeline refresh. No admin fallback,
runtime log fetch, artifact read, automatic upload or persistent log cache occurs.

Before ownership changes, discovered instance coordinates must agree with all
installed permission sets, and the discovered identity-store ID must agree with
the owned delegated groups. A mismatch stops before checkpointing or replacing
resources. Both `d-` hexadecimal and legacy UUID identity-store IDs are supported.

Disabling diagnostics removes assignments while preserving the owned identities,
memberships and last installed policy/output without fresh log discovery.
Re-enabling refreshes scope before restoring assignments. Old/replaced groups
can consequently become unreadable. These semantics apply to upgrades through
the existing organization pipeline as well as new installs.

## Quotas and provisioning

Identity Center permits 32,768 bytes total inline policy, but only **10,240 bytes
of non-whitespace characters**. The builder uses compact JSON and rejects policies
over 10,240 bytes before deployment. The three standard build jobs fit even with
maximum-length CodeBuild physical names. Extra groups or unusually long custom
names may exceed the quota; the builder never broadens access to make them fit.

The management execution role grants permission-set create/read/update/inline-policy/
provision operations and account-assignment lifecycle operations for management
and member targets. Its assignment action allowlist covers SSO `account/*`
resources because management-provisioned sets must be assigned from management,
even when the target is a member. Reserved `AWSReservedSSO_*` IAM role provisioning
and CloudFormation permissions remain management-account scoped. Delegated groups
use the member administration path; diagnostics assignments for every account
use the management-owned set and management execution path. No additional keys,
pipeline credentials or delegated permission-set copies are created.

Local policy-evaluation fixtures cover representative allowed and denied cases,
not the complete AWS authorization engine. Provisioned stack structure alone does
not prove effective permissions: after rollout, verify a diagnostics-only user's
intended metadata/log reads. Do not attempt writes or destructive calls to test
denials; use an administrator-reviewed authorization analysis instead.

## AWS authorization references

Action names, resource types, dependencies, conditions and limits were reviewed
against these public references on 2026-11-17 (documentation, not deployed facts):

The batch-build metadata action and CloudWatch `aws:ResourceAccount` boundary were
additionally checked against the current CodeBuild/IAM references on 2026-11-20.

- [STS](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sts.html)
- [CloudFormation](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscloudformation.html)
- [CodePipeline](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscodepipeline.html)
- [CodeBuild](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscodebuild.html)
- [EventBridge](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoneventbridge.html)
- [IAM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html)
- [Organizations](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsorganizations.html)
- [Identity Center](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsiamidentitycenter.html)
- [Identity Store](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentitystore.html)
- [CodeCommit](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awscodecommit.html)
- [KMS](https://docs.aws.amazon.com/service-authorization/latest/reference/list_kms.html)
- [S3](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html)
- [ECR](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonelasticcontainerregistry.html)
- [CloudWatch Logs](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncloudwatchlogs.html)
- [CloudWatch LogGroup ARN forms](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_LogGroup.html)
- [Policy variables](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_variables.html)
- [Resource-owner context](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-resourceaccount)
- [Identity-enhanced session context](https://docs.aws.amazon.com/singlesignon/latest/userguide/condition-context-keys-sts-idc.html)
- [Identity Store request IDs and dependent resources](https://docs.aws.amazon.com/singlesignon/latest/IdentityStoreAPIReference/API_ListGroups.html)
- [Policy evaluation](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_evaluation-logic.html)
- [NotResource](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_notresource.html)
- [Identity Center quotas](https://docs.aws.amazon.com/singlesignon/latest/userguide/limits.html)
