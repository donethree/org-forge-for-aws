# F[ORG]E — Architecture

F[ORG]E manages the organization foundation; projects own application delivery.
A project does not need a pipeline, and the platform provisions no project CDK
toolkits. For installation, follow [Prerequisites](PREREQUISITE.md)
and [Getting started](GETTING_STARTED.md). [Operational constraints](#operational-constraints)
cover Git destinations, regions, budget contacts and runtime requirements.

## Account map

- **Management**: bootstrapless, asset-free native accounts/OUs, policies, budgets and
  management-owned permission set resources; no workload stores or pipelines.
- **org-infra**: organization repository, self-updating GitOps pipeline and artifacts, delegated Identity
  Center resources and foundation reconciliation.
- **source**: application repositories. The platform does not place project
  pipelines, jobs or artifacts there or create application forwarding roles.
- **dns**: optional retained bare parent zones (`createHostedZone`). Project CDK
  owns application zones; registrar changes remain manual.
- **Project accounts**: newly provisioned beta/prod/named sandbox accounts. The
  platform creates accounts, access and protected repositories; projects
  bootstrap their own CDK toolkits and own their workloads.

An existing standalone account becomes the management account when it creates
the organization; no root-user conversion is involved. Keep project workloads
out of that account. This foundation creates new managed member accounts, not an
automatic migration of existing workloads/member accounts. Applying it to an
existing organization also requires reviewing the effect of root-level policies.

## Control-plane and project delivery flows

1. An authorized management-account operator performs initial bootstrap: native
   account/OU ownership, org-infra's toolkit, the organization repository and the
   initial organization pipeline. Bootstrap seeds committed configuration/source;
   it is not a generated application-pipeline installer.
   Read-only preflight requires ALL features and the root SCP policy type to be
   ENABLED before stack changes; it never enables policy types implicitly.
2. Commits to the organization repository's `main` branch trigger its colocated
   organization pipeline. Normal CDK synthesis and self-mutation manage that
   pipeline; foundation approval precedes native reconciliation.
3. Reconciliation assumes the management deployment role, discovers durable
   ownership and applies account topology and platform targets through native
   CloudFormation change sets with per-stack checkpoints. The queue serializes
   pipeline runs, not independent management operators.
4. Projects choose their own build, test, deployment and promotion process.
   The organization pipeline does not deploy project code or manage project
   approvals. Organization configuration changes still pass through it.

Bootstrap handoff observes automatic creation, source-triggered work and native
restarts after pipeline-definition changes for the exact seeded commit, rather
than starting another execution. Native source action and
artifact revision bindings distinguish a matching successful/paused execution
from unrelated history. Missing execution visibility is polled to a bounded
timeout; failed or mismatched work requires inspection, never assumed success.
Rerunning unchanged source does not queue another execution, while a genuinely
new commit still requires its own native execution and approval.

The organization repository and its local source trigger live beside its pipeline
in org-infra; there is no cross-account organization Git role or forwarding bus.
CDK Pipelines synthesizes only the organization pipeline, self-mutates, then gates
native foundation reconciliation on approval. Reconciliation consumes the original
source revision, assumes only the bound management deployment role, and does not
deploy a management CDK stage or use a management toolkit. Bootstrap creates the
pipeline once; steady foundation reconciliation inspects/preserves its native
template rather than competing with self-mutation as an update owner.
No centralized images account, AMI journal or application ECR-sharing layer remains.

Optional [SCP selections](SCP_CATALOG.md) are processed inside Reconcile after
approval and before project access and imports. Exact root/OU and policy evidence
is checked against native ownership. New bundles use one retained policy stack
per selected scope; legacy root resources stay in `OrgForgePoliciesStack`. No
preview action, extra approval, or change to baseline ownership is involved.

After normal Reconcile readiness passes, the same build can publish access for
newly enrolled projects. It derives the batch from the private final context for
that commit, creates or verifies one installation binding in Parameter Store,
then synchronously invokes the exact Lambda version published by self-mutation.
That version independently reads the binding before touching Identity Center.
There is no grant registry, automatic revocation or membership update. Profile
coordinates are emitted only after the qualified function confirms success.

Protect the writer's execution role and permission to pass it to a function.
The writer checks ownership before reusing a permission set and supplies
ownership tags only when creating sets.
IAM Identity Center also requires tag permission for that creation request, so
tags alone do not protect against a compromised writer or execution role.

### Artifact encryption

The organization repository, pipeline and build jobs share org-infra. Its artifact
bucket defaults to SSE-S3, and CodePipeline uses its default AWS-managed `aws/s3`
key for pipeline artifacts. No customer-managed key or alias is provisioned.
Assuming a management/member role for SDK reconciliation does not move pipeline
artifact consumption into that account.

Readiness checks the owned artifact bucket and same-account action roles without
requiring KMS inspection permissions. Older templates with an explicit customer
key still require that key and its matching alias to be owned and healthy. See
[migration guidance](RECOVERY.md#changing-organization-artifact-encryption) before
upgrading such an installation. Project workloads and project-owned pipelines
choose their own encryption, subject to their AWS services' requirements.

## Native authority and retained safety

CloudFormation is durable ownership authority, including inactive resources.
OrgForgeBootstrapStack records immutable accounts, child/target coordinates and
pending/owned/deleting intent. Checkpoints update a real OU revision tag, not just
metadata. Templates, physical IDs, outputs, tags and health must agree. There is
no separate application-state backend or aggregate last-success transaction;
pipeline artifact S3/KMS and normal CDK asset stores are not ownership databases.

Native deployment authorization distinguishes an absent CREATE from an UPDATE
of a verified owned stack ARN. Installation/account/region coordinates and
registered ownership are checked before mutation; new management candidates are
preflighted before their intent is added to the journal. A late same-name
collision cannot silently turn creation into an update. Matching tags/names do
not authorize adoption, and an established missing stack requires recovery.

Generated config/live context are disposable projections. CODE_ZIP needs no Git
history for identity. Missing/foreign stacks, failed state and writer conflicts
fail closed. Config removal never closes accounts; explicit retirement remains
separate. Reenable preserves original identities rather than recreating names.
Explicit retirement checkpoints verified deactivation evidence and closure
intent/result in the management root. Retired-account targets remain historical
ownership records but are excluded from executable deployment/readiness reads;
interrupted closure-result checkpoints recover from Organizations state without
assuming a role in the retired member. Unrecorded absence is not retirement.
Receipts bind account identity to deactivated target ARNs/template fingerprints;
pending intent is persisted before CloseAccount and acceptance afterward. Receipt
evidence cannot be forgotten/rewritten, and state cannot regress. A pending
receipt plus live PENDING_CLOSURE/CLOSED/NOT_IN_ORGANIZATION can recover an
interrupted result checkpoint without member access. Any retirement receipt
blocks automatic reactivation; older unjournaled closures or Support reopening
need explicit management recovery. External workload decommissioning remains an
operator acknowledgement, not an automated platform guarantee.

## Identity Center and GitOps

Organization CI reconciles config with native ownership and dependency-ordered,
per-stack checkpoints. The platform toolkit covers org-infra only. Asset-free
native platform stacks (member access, repositories and DNS) default to
bootstrapless synthesis and require no target toolkit
SSM version parameter or asset publishing. These defaults reject file/Docker
assets; asset-bearing changes need an explicit deployment design. The organization
pipeline keeps normal CDK synthesis and its org-infra toolkit.
Identity-disabled fresh installs make no identity calls; disabling managed identity
deletes/waits only assignment stacks and retains reusable groups/sets. OrganizationAdmin is the
management-owned permission set. Management executes all its assignments, including
those targeting org-infra, source, optional DNS and project accounts. Identity
Center does not allow a delegated administrator to manage permission sets already
provisioned in management. Routing follows the permission set's management context,
not the target account: delegated org-infra owns the groups, delegated-only sets
and their assignments; shared-set assignments belong to management's
`OrgForgeAccessAssignmentsStack`.
Assignment tuple identities stay stable when declarations are reordered.

Optional `identity.permissions.diagnostics.enabled` derives an additional `OrgForgeDiagnostics`
group and permission set without changing the legacy three-group/six-set config
contract. Management owns the single custom-policy set (`PT1H`); delegated
org-infra owns its group, but management executes diagnostics assignments for
**every** eligible target account. Management assignments are a second wave after
native group output discovery. The default remains off; enablement uses the
normal organization pipeline. Disabling removes
assignments but preserves the set/group and last policy; re-enable refreshes policy
before restoring assignments. Group memberships are never changed by F[ORG]E.

The [diagnostics policy](DIAGNOSTICS_POLICY.md) fences reads with explicit denies.
Account-local metadata uses the current principal account; platform logs use
verified installed pipeline coordinates, not a blanket log prefix. Log ownership
is required before mutation on first enablement as well as upgrades. Output
projection distinguishes not-yet-created diagnostics from a lost owned output.
Native provisioning and wiring checks do not establish effective SSO permissions.

Repository creation does not depend on an enabled/discovered account. A
`repository:false` declaration is account-only. Org-forge must not adopt external
application pipeline/support stacks as update/delete targets. Project pipeline
approvals are project-owned — the platform `ReleaseApprover` permission set
approves only the organization pipeline. Project Git and merge grants are scoped
to an exact repository in the shared source account; project admins do not get a
source admin grant from their project account role.

## Trust and verification boundaries

Bootstrap's final management trust is the native org-infra account principal plus
exact OrgForgeDeployBuildRole PrincipalArn. Reruns preserve narrowed trust. Member
platform access does not admit obsolete application build roles. Human access and
machine trust are separate. Direct project setup uses the caller's SSO portal,
not a management role chain. Project admin grants are scoped to the assigned
account and subject to organization guardrails. Reconcile, the access writer,
and the CLI do not verify effective isolation for individual grants.

Existing `AuthorBridge` paths are not a supported project access workflow.
Ordinary Reconcile preserves them without creating or restoring trust. A separately
approved cutover verifies continuity and removal of source trust from both `Author`
and `SourceDeploy` before deactivating the selected member bridge.

For human login, follow [account setup](GETTING_STARTED.md#open-org-infra-before-identity-center-access-is-available).
Management-origin console switching and CLI role profiles work before member
Identity Center assignments exist, including the first organization pipeline approval.
The [organization access guide](ORG_ACCOUNT_ACCESS.md) and
[project access guide](PROJECT_ACCOUNT_ACCESS.md) explain profile setup and the tasks each profile supports.

Standalone [imported accounts](IMPORTED_ACCOUNT_ACCESS.md) are reconciled after
core verification by the separate `ImportAccounts` action. Each uses a root-child
OU and management import receipt, independent of legacy account inventory. A
fixed service-managed StackSet deploys only the imported entry role using the
recorded OU, exact account and home Region. No project targets are synthesized.

SDK/CLI authentication keeps refreshing providers. For environment-backed source
profiles, original upstream credentials travel only in a child-only environment
bridge and are restored inside the credential-process helper. The outer CLI's
standard credential variables remain unset, selecting the intended member
profile. Nonsecret temporary chain/config files never store resolved credentials;
the parent environment is not rewritten. Container chains do not receive ambient
profile-source credential bridges.

The V2 QUEUED organization pipeline does not lock manual bootstrap/reconciliation/
retirement writers. Exclude overlap. Native fingerprints detect some conflicts;
multi-stack work can partially apply and must recover from the native journal.

The [pipeline readiness contract](PIPELINE_READINESS.md) defines which deployed
pipeline fields are compared and which response attributes are intentionally ignored.
`control-plane structure verified` is not proof of real events, KMS transfer,
application self-update, isolation enforcement or workload deployment.

The organization foundation and an application's deployment are separate:
installing the former does not install or verify the latter. See the operational
constraints below and [Recovery](RECOVERY.md) for deployment and maintenance limits.

## Operational constraints

- **Git destinations:** before bootstrap seeding, inspect any existing `codecommit`
  remote's effective fetch and all push URLs, including URL rewrites. They must
  point to the intended org-infra repository; the seeder does not fully enforce this.
- **Regions:** use a default-enabled home region supporting the required services.
  Region validation does not enforce service availability or enable opt-in regions
  in new accounts. Projects handle their workload-region readiness.
- **Budget contacts:** use at most ten unique alert emails. Updating an existing
  budget's recipients can fail custom-name replacement; plan a reviewed migration
  and recovery before making that change.
- **Runtime:** use a patched Node 22 release at least 22.13 and pnpm 11.10.0, rather
  than relying only on the package's broader Node major-version floor.

## Cost discipline

No NAT, database, Config, GuardDuty, Security Hub or CloudTrail by default. Budgets
email subscribers directly. Route 53, builds/pipelines, S3/KMS and project-owned
ECR incur usage costs. Optional S3 encryption-header denial is default-off;
bucket-default encryption alone does not satisfy the explicit upload-header requirement.
