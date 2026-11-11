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

## Getting started

Follow the [one-time prerequisites](#one-time-human-prerequisites) and
[operating limitations](#known-operating-limitations) before installing. The steps
below cover configuration, initial installation, account/access handoff and
ongoing GitOps. Bootstrap changes billable AWS resources; running it is an explicit
operator decision, not a read-only check or evidence of production readiness.

### 1. Prepare the management account and tools

1. Secure the account's root user with MFA and recovery/billing contacts. Use an
   authorized administrator role/profile named `management`, not root access keys.
   Configure that profile using your normal temporary/federated credential method;
   credentials must never go in this repository. If you currently have only root
   console access, establish non-root administrative access first; see the
   [AWS CLI authentication/configuration guide](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-configure.html).
2. Use the intended management account's **ALL-features** organization. If the
   account is standalone, create the organization in the AWS Organizations console
   first. Verify the root's **SERVICE_CONTROL_POLICY is ENABLED**. Review existing
   policies/resources before installing into an existing organization; existing
   workload/member-account adoption is unsupported.
3. If identity is enabled, enable the **organization instance** of IAM Identity
   Center in your chosen home region (`us-west-2` in the example below).
   Use the supported identity groups/permission sets from the starter. Human
   enrollment and group membership happen after the foundation pipeline provisions them.
4. Check Organizations account-creation quotas, deliverable email aliases and
   CodeCommit/CodePipeline availability in your chosen home region.
5. Install a current patched Node 22 version (at least 22.13), pnpm **11.10.0**,
   Git and AWS CLI v2. Clone your own copy of this repository and configure your
   Git author. Authenticate before running the commands below.

```bash
git clone <your-repository-url> org-forge
cd org-forge
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
node --version
pnpm --version
aws --version
aws sts get-caller-identity --profile management
```

Confirm the returned account ID is the intended management account. The last
command is read-only, but the installation command in step 3 is not.

### 2. Configure the organization and projects

```bash
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

Replace the copied config with the following starting shape and replace **every
uppercase placeholder**. It declares org-infra, source and one project's beta
account. DNS, prod and sandbox accounts are omitted; enable them deliberately as
needed. Use `projects: []` for foundation-only installation. The imported starter
keeps the supported Identity Center/security configuration; no AWS IDs are supplied.

```ts
import starter from './organization.config.example.js';
import type { OrganizationConfigInput } from '../lib/config/schema.js';

const config = {
  ...starter,
  organizationName: 'YOUR-UNIQUE-LOWERCASE-SLUG',
  homeRegion: 'us-west-2',
  accountEmail: { domain: 'YOUR_EMAIL_DOMAIN', localPartPrefix: 'aws' },
  foundation: { ...starter.foundation, dns: { accountName: 'dns', enabled: false } },
  dns: { parentDomains: [], createHostedZone: false },
  billing: { alertEmails: ['YOUR_BILLING_EMAIL'] },
  projects: [{
    key: 'app',
    repository: 'app',
    delivery: { enabled: true, branch: 'main' },
    environments: {
      beta: {
        enabled: true,
        accountName: 'app-beta',
        email: 'YOUR_UNUSED_BETA_ACCOUNT_EMAIL',
        deployRegions: ['us-west-2'],
      },
    },
  }],
} satisfies OrganizationConfigInput;

export default config;
```

With this email strategy, the foundation uses `aws+org-infra@YOUR_EMAIL_DOMAIN`
and `aws+source@YOUR_EMAIL_DOMAIN`; test receipt of these aliases beforehand.
The project beta email is the explicit unused address you supplied. Account emails
must be unique and must not already belong to AWS accounts. Use no more than ten
billing recipients, without duplicates. See the budget-contact migration constraint
before changing an existing budget's recipients.

Keep project keys, account names/emails and organization identity stable. Add
projects/environments through this configuration, not by manually creating accounts.
Use `repository: false` for an account-only project and do not enable delivery for
it. Repository delivery otherwise defaults to enabled on branch `main`.

```bash
pnpm config:check
pnpm exec tsc --noEmit
git add config/organization.config.ts
git diff --cached
git commit -m "Configure organization and projects"
git status --short
```

Review that commit for secrets and ensure intended source/imports are committed.
Bootstrap rejects unrelated staged/unstaged/untracked deployment source. Its only
permitted generated-file exception is `config/organization.generated.ts`.

### 3. Preflight, then install the control plane

With an existing organization as described in step 1, no creation flag is needed.

First inspect the fresh checkout's Git configuration. It should not already have
a `codecommit` remote or any URL/push rewriting. If it does, stop and resolve the
destination explicitly before seeding (R06); do not overwrite an
unrelated remote. The second command below can exit 1 when no matching settings
exist, which is the expected clean case.

```bash
git remote -v
git config --show-origin --get-regexp 'url\..*\.(insteadof|pushinsteadof)|remote\.codecommit\.(url|pushurl)'
```

Then run preflight and explicitly authorize installation by invoking bootstrap:

```bash
pnpm org-forge:preflight -- --profile management --bootstrap
pnpm org-forge:bootstrap -- --profile management
```

Initial preflight is read-only and allows an absent native root/missing SSO
delegation that bootstrap can repair. Without `--bootstrap`, preflight checks
steady ownership/delegation. Bootstrap creates/changes AWS resources, creates member
accounts and seeds the organization repository. Do not run it concurrently with
other foundation writers. If deliberately letting bootstrap create an absent
organization instead, its explicit `--create-organization` flag is the alternative
creation path—not an option for preflight. That path can pause for Identity Center
setup after creating the organization.

Follow JSON output and the process exit code:
- `awaiting-prerequisites` / exit **3**: resolve the named prerequisite, then rerun.
  Missing Identity Center names the management-console region and stops before
  stack changes; enabling it is human work.
- `awaiting-approval` / exit **3**: inspect and approve the **named pipeline
  execution** in org-infra. For the first approval, your management administrator
  can switch/assume into org-infra's `OrganizationAccountAccessRole`; do not wait
  for Identity Center assignments that this execution has not created yet.
- After approval, rerun bootstrap with unchanged source. It observes that seeded
  revision's execution instead of starting a duplicate. A new generated-file or
  configuration commit is a new revision and can require another approval.
- `control-plane-installed` / exit **0**: initial organization pipeline succeeded;
  human enrollment and project workload installation are separate steps.

If no matching execution appears before the bounded timeout, inspect source
triggers and native execution history. Bootstrap does not manually queue a
replacement. Stop and inspect other errors before retrying; do not assume rollback
removed accounts or the explicitly created organization.

The organization repository is `organization` in **org-infra**, not `source`.
Before a subsequent bootstrap seed, address R06: verify the effective fetch and
**every push** URL of its `codecommit` remote match the printed org-infra repository
URL, with no divergent push URLs or Git URL rewrites. The tool does not fully
enforce that check for you.

```bash
git remote get-url --all codecommit
git remote get-url --push --all codecommit
```

### 4. Verify accounts, repository and access

After the approved reconciliation finishes, verify in the AWS consoles:
- Organizations contains the configured foundation and project accounts under the
  intended OUs, without unexpected additional accounts.
- Org-infra contains `organization` and `OrgForgeOrganizationPipeline`; the
  intended source revision completed its synth/self-mutation/approved reconciliation.
- Source contains each declared project repository and its project foundation
  stack, including `OrgForgeSourceDeploymentRoleArn` when delivery is enabled.
- Enabled project accounts contain their native baseline and project AuthorBridge
  where delivery is enabled. A repository can exist before a workload account is ready.
- If enabled, Identity Center has the expected groups/sets. Enroll user/group memberships
  and verify intended account access, including beta administration where configured.
- Management CloudFormation inventory/ownership is healthy and termination
  protection is enabled; verify billing notification receipt separately.

Use the [source access profiles](#source-access-profiles) below
for the beta-admin → AuthorBridge → source Author/SourceDeploy path. Author is for
repository work; SourceDeploy is intentionally administrative in shared source.
Never put management credentials into project code or pipeline configuration.

The platform does not generate application CDK or pipelines. To deploy an
application, supply the project's own CDK app and follow the
[admin-run first install](#admin-run-first-install-per-project-once) below.

### 5. Use the organization repository for ongoing changes

Use org-infra's organization repository for subsequent configuration changes.
Configure a local `org-infra-admin` profile for an authorized org-infra role or
Identity Center session. For example, this local AWS config chains the existing
management administrator profile into the new account's access role (replace the
placeholders; never put credentials in the repository):

```ini
[profile org-infra-admin]
source_profile = management
role_arn = arn:aws:iam::<org-infra-account-id>:role/OrganizationAccountAccessRole
region = <home-region>
```

Confirm the caller account is org-infra, then clone the organization URL printed
by bootstrap into a new folder. This repository is now the source of truth; do not
repeat initial bootstrap for routine configuration changes.

```bash
aws sts get-caller-identity --profile org-infra-admin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <printed-organization-clone-url> org-forge-organization
```

Edit desired configuration in the new clone, validate it and review the diff.
Before pushing, verify the effective fetch and **all push** destinations belong
to the intended org-infra repository, with no divergent URL rewrites (R06).

```bash
cd org-forge-organization
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
pnpm install --frozen-lockfile
# Edit config/organization.config.ts, then:
pnpm config:check
git add config/organization.config.ts
git diff --cached
git commit -m "Update organization configuration"
git remote get-url --all origin
git remote get-url --push --all origin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin codecommit credential-helper $@' \
    -c credential.UseHttpPath=true push origin HEAD:refs/heads/main
```

Inspect and approve the resulting organization pipeline execution; verify the
reconciliation completes. Serialize it with manual bootstrap/recovery/retirement
writers. For each new project, repeat the account/access handoff and project-owned
first install, not the organization installation. Budget-recipient updates need
the reviewed migration/recovery described under operating limitations (R11).

### 6. Stop safely if anything fails

Capture the execution/stack ID and events; follow [Recovery](docs/RECOVERY.md).
Do not delete inventory stacks, recreate account identities or repeatedly rerun
against failed/nonterminal stacks. Deleting this checkout/config does not close
accounts or stop billing. External workload teardown is your responsibility;
account closure is a separate explicit, destructive retirement operation with a
90-day window. No teardown/retirement is part of onboarding.

## Local development and packaging

With dependencies installed and configuration prepared:

```bash
pnpm config:check
pnpm exec tsc --noEmit
pnpm test
pnpm synth
pnpm org-forge:package -- --output dist/org-forge-template.zip
```

Tests include local synthesis. These commands are development checks, not AWS
deployment or live acceptance. Org-forge provisions no project CDK toolkits.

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
    handoff. The local profile chain is shown below; no IAM edits are required.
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

### Source access profiles

The account handoff supplies the beta/prod bridge ARN and the source foundation's
`OrgForgeSourceDeploymentRoleArn`. Use their actual shared `OfD<token>` prefix in
your local AWS config. `beta-admin` below is an existing authorized member admin
profile; a prod admin uses its corresponding member bridge instead.

```ini
[profile project-bridge]
source_profile = beta-admin
role_arn = arn:aws:iam::<beta-account-id>:role/OfD<token>-AuthorBridge
region = <home-region>

[profile project-source-deploy]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-SourceDeploy
region = <home-region>

[profile project-source-author]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-Author
region = <home-region>
```

Use `project-source-deploy` for source bootstrap/initial pipeline deployment and
`project-source-author` for Git. Verify the selected caller account/role before
each operation. The Author role is repository-only and cannot assume SourceDeploy.
A beta administrator is not automatically an administrator of sibling targets;
bootstrap each target with its own authorized administrator credentials.

For the project repository, use its source-account clone URL with a command-local
Git helper, rather than management credentials or a globally changed helper:

```bash
git -c credential.helper= \
    -c 'credential.helper=!aws --profile project-source-author codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <project-repository-clone-url> app
```

Use the same helper/profile for subsequent Git operations and follow the protected
branch's review/merge rules; do not bypass them with SourceDeploy's admin authority.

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
| Regions (R09–R10) | An accepted AWS region is not necessarily supported by required services. Opt-in home regions are not automatically enabled in new accounts. Use a service-supported, default-enabled home region for installation; workload-region readiness remains the project's responsibility. |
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
