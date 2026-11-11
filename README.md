# F[ORG]E

*An AWS organization/account/repository/access foundation, managed through GitOps.*

**Status: implemented foundation; live AWS acceptance pending.** Accounts,
repositories, scoped access, native ownership checks and journaled retirement are
implemented. Application delivery is project-owned, with an admin-run first
pipeline install. Local tests and source review do **not** establish that a fresh
organization can bootstrap, reconcile and run a project end to end in AWS. Treat
an initial live installation as a supervised pilot, not a production-ready
deployment. See [known operating limitations](#known-operating-limitations).

## Responsibility boundary

Org-forge owns accounts/OUs, application repositories, Identity Center access,
service control policies, budgets and optional bare parent DNS zones. Application
CDK outside this repository owns each project's pipeline, jobs, tests, approvals,
release artifacts, runtime roles and workloads. No example application or project
CDK is shipped. Starter configuration has `projects: []`.

There is no centralized images account, ECR sharing framework or AMI sharing
journal. Application CDK owns ECR push/pull permissions and immutable release
promotion within its project accounts. Removed configuration fields are rejected,
not silently ignored.

Projects share the source account, and the platform does not enforce isolation
between them there: each project's pipeline runs under the deploying admin's own
bootstrap/deploy authority, so cross-project separation inside the source account
is an administrative responsibility, not a platform guarantee.

## Using an existing AWS account

Your existing standalone AWS account can become the **management account** when
you create an AWS Organization with it. This is not a conversion into a root
user: every account already has a root user, and the Organizations root is the
organization's top-level container. Use an authorized administrator session for
installation and day-to-day work, not root-user access keys.

Prefer a dedicated management account without project workloads. Existing
resources are not automatically moved into the new project accounts. If your
account is already a member of another organization, this is not an automatic
promotion/migration path. If it already manages an organization, review existing
accounts and policies before applying root-level SCPs; do not assume adoption of
an existing production organization is harmless.

AWS guidance: [create an organization](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_org_create.html)
and [management-account best practices](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_best-practices_mgmt-acct.html).

## One-time human prerequisites

- Secure the management account: **root MFA**, recovery email, payment/contact
  details and an authorized CLI session. Automation cannot enroll humans or MFA.
- AWS Organizations must have **ALL features**, not consolidated billing only.
  If no organization exists, bootstrap can create one only with explicit
  `--create-organization` consent. Read-only preflight never creates it.
  Existing workload/member-account adoption is unsupported; managed project
  accounts are newly created. Unrelated organization resources are not adopted.
- Verify `SERVICE_CONTROL_POLICY` is **ENABLED on the organization root**.
  ALL features alone does not prove this. Preflight reads the actual root policy
  status and refuses stack changes while it is missing, pending or ambiguous;
  enabling the policy type and waiting for ENABLED remain operator work.
  Check account-creation quotas and prepare for ongoing member-account charges.
- Prepare unique deliverable account emails; plus-addressing must work with your
  mail provider. Do not depend on DNS that this installation will later create.
- If enabled, enable the organization **Identity Center** instance in homeRegion
  and enroll users/group memberships. Delegated administration is automated by
  bootstrap; external identity providers are unsupported. Fresh identity-disabled
  installs skip identity/delegation work; approval still needs authorized humans.
- **Domains/registrar**: project CDK owns application DNS. Optional
  `dns.createHostedZone: true` creates only bare parent zones. Set actual
  `ParentZoneNameservers*` values at the registrar, never zone IDs. No automatic
  registrar migration is promised.
- Use a current patched Node 22 release (**at least 22.13**), pnpm 11.10.0, Git
  and AWS CLI (CodeCommit helper). The package/preflight major-version floor is
  less strict than the actual toolchain requirement. Configure a Git author,
  commit intended configuration/imports, and serialize native writers.
- Start with a default-enabled commercial home region supporting CodeCommit,
  CodePipeline/CodeBuild and your chosen Identity Center setup; `us-west-2` is a
  conservative starting choice. Verify service/account availability yourself.
  Current validation does not enforce that intersection or enable opt-in regions
  in new accounts. See the limitations below before choosing other regions.

## Local commands

```bash
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
# edit naming, deliverable emails, supported region and desired declarations
pnpm config:check
pnpm test
pnpm synth
pnpm org-forge:package -- --output dist/org-forge-template.zip
```

For an operator-authorized first installation, use `pnpm org-forge:preflight --
--profile management --bootstrap` for read-only initial-install checks (an absent
root/missing SSO delegation is repairable). Without `--bootstrap`, preflight
requires steady native ownership/delegation. `pnpm org-forge:bootstrap --
--profile management [--create-organization]` performs explicit installation/repair;
never pass the creation flag to preflight. Existing billing-only organizations
are not silently upgraded, and member callers are refused.

Bootstrap emits JSON `awaiting-prerequisites`, `awaiting-approval`, or
`control-plane-installed`. The first two exit **3** and require a human step,
not blind retry or a claim of success. Missing Identity Center gives the exact
management-console region and stops before stack changes. Enable it and rerun.
The first approval needs authorized org-infra admin credentials if the pipeline
has not yet created Identity Center groups/sets. Enroll users/group memberships
after provisioning; MFA/registrar work remains human. Installed means the initial
organization pipeline succeeded, not project delivery or live acceptance.
Bootstrap observes the native execution for the exact Git revision seeded to the
organization repository. An unchanged-revision rerun resumes its approval/success
without starting another run; a new commit legitimately needs new work/approval.
If no matching execution appears before the bounded timeout, inspect the source
trigger and native execution history rather than expecting bootstrap to queue a
replacement automatically.

New projects declare stable keys, repositories (or `false` for account-only),
explicit account names/emails and enabled beta/prod/sandbox environments. A
repository may receive source before any workload account is ready. Delivery
defaults to enabled on branch `main` for repositories. Org-forge does not
generate application pipelines and provisions no project CDK toolkits.

## Admin-run first install (per project, once)

The platform stops at accounts, the protected repository and access. A beta or
prod account admin performs the standard CDK first install from their normal
admin session — no platform permission grants are needed:

1. From your beta/prod admin session (supported Identity Center
   `OrganizationAdmin` or `OrganizationAccountAccessRole`), assume that member's
   project `OfD<token>-AuthorBridge`, then the source account's separate
   `OfD<token>-SourceDeploy` role. Both grants are provisioned automatically.
   The foundation publishes `OrgForgeSourceDeploymentRoleArn`; use the source
   account ID and project bridge/deployment ARNs supplied with the account
   handoff. [Quickstart](docs/QUICKSTART.md#source-deployment-credentials) shows
   the local profile chain; no IAM edits are required.
2. Clone/push through the separate repository Author path and add the project's
   CDK app. An Author session alone cannot bootstrap or deploy.
3. Using SourceDeploy credentials, run `npx cdk bootstrap` once in the source
   account. Using each target's own authorized admin credentials, in each member
   account/region the pipeline deploys to, run
   `npx cdk bootstrap --trust <source-account-id> --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess`
   so the source pipeline roles may deploy there (standard CDK Pipelines
   cross-account bootstrap).
4. Using SourceDeploy credentials, run `npx cdk deploy` for the project's pipeline stack. The project's own
   self-updating CDK pipeline takes over from the first push onward; org-forge
   never deploys project code again.

SourceDeploy is intentionally administrative in the shared source account;
it is not a cross-project isolation boundary. Disabling delivery fences the
platform handoff role, not administrator-created alternate access or the
project-owned pipeline. These steps do not imply that other open provisioning
findings have been resolved or that live deployment has been verified.

## Native ownership, lifecycle and evidence

CloudFormation templates, physical IDs, outputs and the versioned root inventory
are durable ownership authority. Generated files are disposable projections, not
Git-HEAD account ownership. There is no separate application-state backend;
ordinary pipeline artifacts and CDK asset stores are not state databases.

Removing declarations never closes accounts. Identity disable removes managed
assignments but preserves groups/permission sets. Inactive accounts, repositories
and zones retain ownership. Application decommissioning is project-owned:
org-forge must not rewrite/delete externally owned delivery stacks. Explicit
retirement uses `pnpm org-forge:retire-account -- --account-id <id> --confirm <id>
--decommissioned --profile management`; the flag acknowledges operator work,
not an automatic workload scan. Foundation/management accounts remain protected.
Retirement first verifies completed platform deactivation and recorded assignment
cleanup, then checkpoints closure intent/result in the management root. Explicitly
retired targets stay in ownership history but leave executable deployment/readiness
selection, so subsequent runs do not need access to the closed account. Pending
closure-result checkpoints recover from Organizations state. Unrecorded absence
still fails closed; old unjournaled closures and reopened accounts need explicit
recovery. A retirement receipt prevents automatic reactivation.

Asset-free native platform stacks deploy without a target CDKToolkit or bootstrap
SSM version parameter and reject file/Docker assets by default. The organization
pipeline alone keeps the platform-managed org-infra toolkit; project CDK manages
its own toolkits. Native deployments require explicit absent-create or verified
owned-update expectations: matching names/tags alone cannot authorize adoption,
and missing established stacks are not silently recreated.

New accounts and parent OUs have Retain deletion/replacement policies. Native
bootstrap enables and rereads actual root-stack termination protection after
successful creation and on reruns, including no-change paths; a protection failure
blocks handoff. Retain is not permission to delete a root and recover ownership.

The V2 QUEUED organization pipeline serializes its own runs, not manual writers.
Exclude concurrent bootstrap, reconciliation and retirement. Failed/nonterminal,
missing owned or foreign stacks and fingerprint conflicts require inspection,
not replacement accounts or deletion of inventory. Multi-stack work is not atomic.

`control-plane structure verified` means native/read-only service checks matched,
not real source events, KMS transfer, project pipeline execution or workload
acceptance. Live AWS testing requires an explicit operator decision to create or
change billable resources; these local results do not authorize an agent to do so.

## Known operating limitations

R01–R05, R07 and R08 are remediated in source and covered by local regressions.
R07 preserves environment-backed profile sources inside the refreshing Git
credential helper without exposing direct source credentials to the outer CLI.
R06 and R09–R13 remain open; accepting their risks does not make them irrelevant
to installation or routine operations:

| Area | Current limitation / operator constraint |
| --- | --- |
| Git seeding (R06) | Divergent push URLs/URL rewrites can send source to a different repository. Verify effective fetch **and all push** destinations for the `codecommit` remote before installation. |
| Regions (R09–R10) | An accepted AWS region is not necessarily supported by required services. Opt-in home regions are not automatically enabled in new accounts. Use a service-supported, default-enabled home region for the initial pilot; workload-region readiness remains the project's responsibility. |
| Budget contacts (R11–R12) | Configure no more than ten alert email entries, without duplicates. Changing recipients for an existing budget can fail custom-name replacement and needs a reviewed migration/recovery; this is a routine-update limitation, not just an optional feature. |
| Runtime (R13) | Use a patched Node 22 version at least 22.13 with pinned pnpm 11.10.0; merely satisfying the advertised Node 22 major floor is insufficient. |

Before relying on this for real projects, separately authorize and complete a
controlled AWS acceptance run: fresh bootstrap through approval, one subsequent
foundation reconciliation, the first external project pipeline install, a real
source-triggered deployment and access/governance checks. Confirm recovery and
billing alerts before expanding usage. Until then, neither production readiness
nor end-to-end deployability is established by this repository's local results.

## Cost discipline and budgets

CodeCommit, CodePipeline/CodeBuild, artifact S3/KMS, optional Route 53 hosted zones
and project ECR incur normal usage charges. Identity Center account access has no
per-user charge. No NAT, database, Config, GuardDuty, Security Hub or CloudTrail
is enabled by default. The optional S3 encryption-header deny is default-off:
bucket-default encryption alone does not satisfy it; canary-test service writers.

Budgets default to $1/$10/$25 monthly actual spend (override sorted positive
cent-valued `billing.monthlyThresholdsUsd`). They email `billing.alertEmails`
directly, with no confirmation step or SNS topic; verify receipt/spam filters.

## Source and packaging safety

Bootstrap requires committed deployment source, no unrelated staged/unstaged or
untracked imports, and rechecks source consistency before mutations/seeding. Only
the generated projection may be dirty. SDK clients retain refreshing profile or
task-role credential chains, not one-hour static member sessions. Native toolkit
deployment uses approved templates/change sets, not an AWS CLI bootstrap cache.
Git uses command-local helpers and temporary credential-process references to the
original authentication source; resolved credentials never enter files or URLs.
For `credential_source = Environment`, original upstream values are passed only
in child environment variables and restored inside the helper process. Temporary
files still contain only profile/chain references; the outer CLI must use the
member credential-process profile, not the original source credentials directly.

Packaging needs Git/zip, a clean tracked tree and a new output path. It archives
approved committed regular blobs, excludes actual config/generated IDs/custom
projects/dependencies/hidden state, and inserts an empty-project starter. Selected
symlinks are refused. Path sanitation is not a secrets scan of source text.

## Documentation

- [Quickstart](docs/QUICKSTART.md) — installation and first project boundaries.
- [Architecture](docs/ARCHITECTURE.md) — native ownership, GitOps and trust.
- [Recovery](docs/RECOVERY.md) — partial runs, wrong accounts and retirement.

One organization repository per AWS organization. This community template is not
affiliated with AWS or a replacement for AWS Control Tower; choose Control Tower
if you need an AWS-managed landing zone.
