# Getting started with F[ORG]E

Start with [Prerequisites](PREREQUISITE.md) to prepare your AWS management account,
administrator login and local tools. This walkthrough assumes those steps are
complete and uses the `management` AWS profile and `us-west-2` home region.

You can install just the foundation first: **org-infra** hosts the organization
repository and pipeline, and **source** hosts future project repositories.
Projects and DNS are optional. You do not need an application or a pilot project
to get started.

## 1. Clone and install

Clone the starter repository and disable accidental pushes back to it before
adding your organization's configuration:

```bash
git clone git@github.com:donethree/org-forge-for-aws.git org-forge
cd org-forge
git remote set-url --push origin disabled
git remote -v
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

In `git remote -v`, `origin` should retain that URL for fetch and show `disabled`
for push. Fetching and pulling starter updates still work. This guards against
accidentally publishing your local configuration with `git push`; it is not a
secrets scan or a security boundary. Bootstrap will use a separate `codecommit`
remote for your organization's repository.

Set your home region for the commands in this guide and confirm your AWS login:

```bash
export HOME_REGION='us-west-2'
aws sts get-caller-identity --profile management --region "$HOME_REGION" --no-cli-pager
```

The returned `Account` must be your intended management account. If your session
has expired, sign in again using the profile from
[Prerequisites](PREREQUISITE.md#5-create-the-management-profile).
Set `HOME_REGION` again if you open a new terminal.

## 2. Configure your organization

Open `config/organization.config.ts`. For a foundation-only installation, replace
its contents with the example below and change **every uppercase placeholder**.
Choose a unique lowercase organization slug, an email domain you control and a
working billing inbox:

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
  projects: [],
} satisfies OrganizationConfigInput;

export default config;
```

This creates org-infra and source, but no DNS, beta, prod or sandbox accounts.
Foundation emails become `aws+org-infra@YOUR_EMAIL_DOMAIN` and
`aws+source@YOUR_EMAIL_DOMAIN`. Confirm those aliases reach your inbox before
continuing. Use at most ten unique billing recipients.

Keep the starter's supported Identity Center groups and permission sets. F[ORG]E
creates these during installation; you will enroll people afterward. If you
chose not to use Identity Center, override the starter with
`identity: { ...starter.identity, enabled: false }`.

### Include a project now, or add one later

You can keep `projects: []` for now and skip the optional project instructions
until you need them. To include a first project, replace the empty array with:

```ts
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
```

This adds a protected `app` CodeCommit repository in source and a new `app-beta`
account. It does **not** create an application or an application pipeline.
Project account email addresses must be explicit, deliverable and unused by
other AWS accounts.

Add prod or named sandbox environments as needed; sandbox names cannot be
`beta` or `prod`. Keep project keys and account names/emails stable: they identify
the accounts and cannot be renamed to create replacements. A repository can
exist before its project accounts are ready. For an account-only project, use
`repository: false` and omit delivery or disable it. Repository delivery defaults
to `{ enabled: true, branch: 'main' }`.

### Optional DNS and budgets

To include parent DNS zones, enable the DNS foundation account, set
`dns.createHostedZone: true` and list your `dns.parentDomains`. F[ORG]E creates
bare parent zones; your project owns application DNS. After installation, use
the actual `ParentZoneNameservers*` outputs to update your registrar, not the
zone IDs. Existing DNS records are not migrated automatically. See
[DNS recovery guidance](RECOVERY.md#inactive-central-zones-after-dns-opt-out)
before disabling or migrating an existing zone.

Monthly budget thresholds default to **$1, $10 and $25**. You can override them
with `billing.monthlyThresholdsUsd` using positive USD amounts with at most two
decimal places, listed in ascending order without duplicates (for example,
`[5, 15, 30]`). Budget alerts email `billing.alertEmails`
directly. Before changing an existing budget's recipients, review the
[budget contact limitation](ARCHITECTURE.md#operational-constraints).

### Validate and commit

```bash
pnpm config:check
pnpm exec tsc --noEmit
git add config/organization.config.ts
git diff --cached
git commit -m "Configure organization"
git status --short
```

Review the staged changes for secrets before committing. Commit any intended
source files your configuration imports as well. Leave the working tree clean:
bootstrap rejects unrelated staged changes and uncommitted deployment source,
including untracked imports. Do not import configuration from outside the
checkout or from ignored directories.

Bootstrap manages `config/organization.generated.ts`, including its generated
commit, for you. That file is the only permitted dirty generated-file exception;
do not hand-edit AWS-assigned IDs. Keep your source unchanged while bootstrap runs.

## 3. Install and approve the foundation

### Check Git destinations

Before bootstrap seeds your organization's repository, inspect your Git remotes
and URL rewriting settings:

```bash
git remote -v
git config --show-origin --get-regexp 'url\..*\.(insteadof|pushinsteadof)|remote\.codecommit\.(url|pushurl)'
```

A fresh clone should not have a `codecommit` remote or URL rewrites. The second
command can exit 1 when no matching settings exist; that is normal. If settings
do exist, check them rather than overwriting an unrelated remote.

On later bootstrap attempts, verify the `codecommit` remote's effective fetch URL
and **every push URL** against the org-infra repository URL printed by bootstrap:

```bash
git remote get-url --all codecommit
git remote get-url --push --all codecommit
```

Do not run those two lookups until the remote exists. The organization repository
is `organization` in **org-infra**, not source. Check URL rewrites too; bootstrap
does not fully enforce these destination checks for you. Never force-push to
resolve an unexpected repository history.

Keep bootstrap's HTTPS remote unchanged until installation and
[Finish bootstrap](#finish-bootstrap) are complete. Routine GitOps can then use
the [GRC remote setup](GIT_ACCESS.md#one-time-local-git-setup). If an exceptional
bootstrap retry is later required, its seed check still expects the exact HTTPS
URL printed by bootstrap; inspect and restore that intended local remote first,
not its AWS repository or permissions.

### Run preflight and bootstrap

From the original checkout:

```bash
pnpm org-forge:preflight -- --profile management --bootstrap
pnpm org-forge:bootstrap -- --profile management
```

Preflight is read-only. Bootstrap creates or changes AWS resources, provisions
member accounts and seeds the organization repository. Those resources incur
AWS charges. Do not run bootstrap, account retirement, manual foundation changes
or organization reconciliation concurrently.

The `--bootstrap` preflight option allows the initial missing installation and
Identity Center delegation that bootstrap will create. Without it, preflight
checks the installed foundation and steady-state delegation instead. A conflicting
Identity Center delegate needs investigation, not an override.

If you deliberately skipped manual organization creation, bootstrap's
`--create-organization` option can create an absent organization. That option is
not accepted by preflight. Bootstrap may then pause for you to enable Identity
Center in the management account and home region. Complete the named prerequisite
and rerun without the creation flag. Unreadable organizations are not treated as
absent, and existing billing-only organizations are not upgraded automatically.

Follow the command's output:

| Result | What to do |
| --- | --- |
| `awaiting-prerequisites` / exit **3** | Complete the named setup step in the specified account and region, then rerun bootstrap. |
| `awaiting-approval` / exit **3** | Review and approve the exact execution it names, following the steps below. |
| `control-plane-installed` / exit **0** | The initial organization pipeline succeeded. Continue to account verification and access. |

Exit 3 means there is a step for you to complete, not that installation is finished.

### Open org-infra before Identity Center access is available

Bootstrap prints org-infra's account ID. You can also find it in the management
account's **CloudFormation → OrgForgeBootstrapStack → Outputs → OrgInfraAccountId**.
`SourceAccountId` identifies source. Other member IDs are listed in
**AWS Organizations → AWS accounts**.

For the first approval, Identity Center's member assignments may not exist yet.
Use the administrator role AWS Organizations creates in new member accounts:

1. Sign in to your **management administrator console**, not root. With the
   prerequisite SSO setup, open the AWS access portal and select
   **management → BootstrapAdministrator**. CLI SSO login alone does not open
   an account console session.
2. In the top-right account menu, choose **Switch role**. With multi-session
   support, choose **Add session → Switch role**.
3. Enter org-infra's **12-digit account ID**, role
   **`OrganizationAccountAccessRole`**, and optional display name `org-infra`.
4. Confirm that the top-right account/role is org-infra's
   `OrganizationAccountAccessRole`, then select your home region.

No member IAM user, root password or access keys are needed. Root cannot switch
roles. When you need another member account, switch back to management first,
then use that account's ID with the same role name.

### Configure member CLI profiles

Follow [Foundation account CLI setup](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup)
for management, org-infra and source. It covers administrator profiles, direct
SSO, account/role checks and separate read-only diagnostics profiles. Project
profiles are documented under [Project account CLI setup](PROJECT_ACCOUNT_ACCESS.md#project-account-cli-setup).
For invited existing accounts that do not need projects, see
[Imported account access](IMPORTED_ACCOUNT_ACCESS.md).

Run `pnpm profiles setup --org` for administrator profiles only. It reuses the
prerequisite `management` profile/session and preserves `BootstrapAdministrator`
or your existing authorized role; it does not configure diagnostics or replace
that role. After diagnostics deployment/enrollment, run
`pnpm profiles setup --org-debug` separately. New-session defaults are
`management-sso` and `management-debug`; valid existing session names are preserved.
Each command clearly identifies the intended user and prints a device-code URL:
open it in that user's dedicated browser profile or a fresh private window, not
an already signed-in administrator browser. Neither opens the default browser or
runs global logout. Setup verifies the actual account/role before saving profiles.

After provisioning a project, run `pnpm profiles setup --project <key>` using the
established management session for administrator/Author/deployment access only.
After diagnostics deployment/enrollment and `--org-debug` setup, separately run
`pnpm profiles setup --project-debug <key>` as the diagnostics user. Each command
authenticates only its own identity and discovers/verifies native account IDs;
administrator project setup does not require diagnostics, and diagnostics project
setup does not require administrator project setup.

#### org-infra-admin

Configure and verify [org-infra-admin](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup) for the
first approval lookup and later organization GitOps administration. This path
does not depend on member SSO assignments already existing.

#### source-admin

Configure [source-admin](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup) when full source-account
administration is needed. For project repository work, use the project-scoped
[source access profiles](PROJECT_ACCOUNT_ACCESS.md#source-access-profiles) instead.

#### Diagnostics profiles (read-only)

After [enabling diagnostics](#read-only-diagnostics), the entire pipeline
execution succeeds and group enrollment is complete, follow
[Foundation diagnostics profiles](ORG_ACCOUNT_ACCESS.md#foundation-diagnostics-profiles-read-only)
for the three foundation CLI profiles, shared SSO session and read-only checks.
Run `pnpm profiles setup --org-debug` as the separate diagnostics user, not the
management administrator. Its default SSO session is `management-debug`.
Use [Project diagnostics profiles](PROJECT_ACCOUNT_ACCESS.md#project-diagnostics-profiles-read-only)
for beta, prod and named sandboxes. Diagnostics cannot approve the first installation.

### Approve the named execution

Use bootstrap's **exact source revision and execution ID** with the
[organization pipeline access and approval steps](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline).
That procedure covers the **org-infra** console/CLI context, authorized approver,
**Foundation → ApproveFoundation**, revision review and failure handling.

Wait for the entire execution to show **Succeeded**, including **Reconcile**.
Do not start another execution or rerun bootstrap while it is **In progress**.
Then return here for the initial bootstrap finish step.

### Finish bootstrap

**Only after Succeeded**, return to your original checkout with unchanged source:

```bash
pnpm org-forge:bootstrap -- --profile management
```

Bootstrap observes the successful execution for the revision it seeded rather
than starting a duplicate. A new configuration or generated-file commit is a
new revision and may require another approval. When it reports
`control-plane-installed` / exit **0**, continue below.

## 4. Verify your accounts and set up access

Check the AWS consoles against the configuration you chose:

- **Organizations:** org-infra and source are under the intended OUs. Your
  management account remains the management account. Project or DNS accounts
  should exist only if you enabled them.
- **org-infra:** `organization` and `OrgForgeOrganizationPipeline` exist, and the
  intended source revision completed synthesis, self-mutation and approved
  reconciliation.
- **Management:** CloudFormation ownership/inventory is healthy and the bootstrap
  stack's termination protection is enabled.
- **Billing:** verify notification receipt separately; resource creation alone
  does not confirm delivery to your inbox.
- **Optional DNS:** apply the actual parent-zone nameservers at your registrar
  and verify delegation.
- **Optional projects:** source contains each declared project repository.
  Account-only projects do not create a repository. For projects with a repository
  and delivery enabled, check the source foundation stack and its
  `OrgForgeSourceDeploymentRoleArn` output. Each enabled project account has its
  member baseline; AuthorBridge roles are provided only for beta/prod accounts
  in projects with a repository and delivery enabled, not for sandbox accounts.

### Enroll people in Identity Center

If identity is enabled, F[ORG]E handles delegated administration, groups, permission
sets and account assignments. You manage users and their group memberships.
After the pipeline creates the groups, add your user to the appropriate group
and verify the intended access in the AWS access portal:

- An authorized `OrgAdmins` member uses `OrganizationAdmin` for administration.
- A `ReleaseApprovers` member uses org-infra's `ReleaseApprover` to review the
  **organization pipeline**, not application pipelines.
- Developers use the account/repository permissions assigned for their work.

For routine work, select the appropriate account and permission set instead of
using the bootstrap management administrator. If identity is disabled, continue
with your authorized non-root administrator/approver access path.

Once an assignment exists, follow [direct SSO for routine foundation access](ORG_ACCOUNT_ACCESS.md#direct-sso-for-routine-foundation-access)
or [project account CLI setup](PROJECT_ACCOUNT_ACCESS.md#project-account-cli-setup).
You may substitute an appropriately authorized direct SSO profile for ongoing
work; it is separate from the management-backed `org-infra-admin` profile.

With `projects: []`, you now have the organization foundation. Continue with
GitOps below; application delivery is optional and separate.

### Read-only diagnostics

For infrastructure troubleshooting without administrator access, enable the
optional **`OrgForgeDiagnostics`** permission set. It uses a dedicated group of
the same name; members do not need to belong to `OrgAdmins` or any other group.
It is disabled by default and requires the supported Identity Center setup.

In your organization's configuration, set `identity.permissions.diagnostics.enabled`
to `true` alongside the existing identity settings:

```ts
identity: {
  ...starter.identity,
  permissions: {
    ...starter.identity.permissions,
    diagnostics: { enabled: true },
  },
},
```

Keep your existing identity settings if they differ from the starter. Do not add
the diagnostics name to the legacy `groups` or `permissionSets` collections.
For an installed organization, use the normal [GitOps workflow](#5-make-ongoing-changes-through-gitops)
to commit and approve this change. You do **not** need to rerun bootstrap,
recreate the pipeline, import resources or manually edit IAM. The existing
organization pipeline must be healthy. You can also enable this option during
the initial configuration.

After the entire approved execution succeeds, an Identity Center administrator
adds your existing user to **OrgForgeDiagnostics**. The permission set is assigned
to management, active org-infra/source, enabled DNS and every enabled, active
project beta/prod/sandbox account. Disabled, pending, retired or suspended
accounts get no new assignment. Only administrators manage group membership;
F[ORG]E does not add users automatically.

**What you can inspect:** infrastructure metadata, including stacks/templates,
pipeline/build status and configuration, IAM policies, organization inventory,
supported Identity Center group/assignment metadata, repository metadata and
artifact-encryption settings. Organization/Identity Center APIs still enforce
their management/delegated-administrator restrictions; not every account can
answer every API. Assignment reads are scoped to the selected account.

**What you can read from logs:** verified CodeBuild log groups belonging to
`OrgForgeOrganizationPipeline` in org-infra (including Synth, self-mutation and
Reconcile), plus exact build/deployment groups of explicitly registered project
pipelines. Project `pipelineDiagnostics` entries identify actual names/stacks;
the organization pipeline proves ownership and installs grants. Application runtime
logs remain excluded, even if similarly named. See [project registration and commands](PROJECT_ACCOUNT_ACCESS.md#pipeline-status-and-builddeployment-logs)
and [organization commands](ORG_ACCOUNT_ACCESS.md#pipeline-status-and-builddeployment-logs).
F[ORG]E discovers installed physical names rather than trusting name prefixes.
Missing/foreign ownership, unresolved logging overrides or an oversized policy
stop enablement rather than granting broader access. Replaced/historical log
groups may become unreadable after reconciliation.

**What this does not grant:** deployment, approvals, writes, role assumption,
Git access, object/file/commit contents, image layers, secret/parameter values,
credentials, decryption or unmasked logs. Repository work still uses Author;
source deployment still uses SourceDeploy. Diagnostics must never be your pipeline
deployment identity. See the [policy reference](DIAGNOSTICS_POLICY.md) for the
precise actions and resource boundaries.

After enablement and group enrollment, configure
[foundation diagnostics profiles](ORG_ACCOUNT_ACCESS.md#foundation-diagnostics-profiles-read-only)
or [project diagnostics profiles](PROJECT_ACCOUNT_ACCESS.md#project-diagnostics-profiles-read-only).
CLI setup and read-only verification commands live in those access guides.

#### Privacy and disabling access

Read-only does not mean nonsensitive. Templates, outputs, policies, account
names/emails, build environment variables, pipeline configuration and platform
logs may contain sensitive information. `logs:Unmask` is not permitted, but not
all sensitive data is necessarily masked. Restrict membership, redact output
before sharing and do not publish diagnostic snapshots.

Remove project pipeline diagnostics registrations before setting
`identity.permissions.diagnostics.enabled` to `false` (or omitting `permissions`
or `diagnostics`), then reconcile normally
to remove diagnostics assignments. The group, its memberships and permission set
remain managed, with the last installed policy unchanged; disabling does not need
fresh log discovery. Re-enabling validates current logs, refreshes the policy and
restores assignments to the same identities—**existing group members regain
access**. With global identity disabled, assignment cleanup still runs while
identity resources are preserved; set diagnostics to false before disabling identity.

Assignment removal is eventually consistent and does not instantly revoke already
issued credentials. Emergency revocation needs an administrator procedure.
Physical deletion of the group/set and downgrading blindly to older code after
enablement are not supported; prefer a roll-forward fix or disable the option.

## 5. Make ongoing changes through GitOps

Use org-infra's **`organization`** repository for future configuration changes.
Do not repeat initial bootstrap for routine changes or edit the starter example
instead of your organization's configuration.

Follow [Git Access → Organization repository](GIT_ACCESS.md#organization-repository)
to clone or open the correct checkout, verify its remote layout and credentials,
and pull the organization's latest history. CLI profile setup stays in
[Organization account access](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup).

Install `git-remote-codecommit` once, then set the verified `codecommit` remote to
`codecommit::<home-region>://org-infra-admin@organization`. The Git guide covers
existing remotes and explicit push URLs. With upstream tracking set, routine work
uses `git pull --no-rebase codecommit` and `git push codecommit`, without repeated
credential-helper arguments. Project repositories use their own source Author or
assigned developer profile as described in [project Git](GIT_ACCESS.md#project-repositories).

### Change, review and push

Use [Change, validate, commit and push](GIT_ACCESS.md#4-change-validate-commit-and-push),
then follow [the matching organization pipeline execution](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline)
through approval and Reconcile. For routine GitOps changes, **do not rerun
bootstrap afterward**.

Add future projects or environments through this same configuration workflow.
F[ORG]E reconciles the foundation while preserving existing account identities.

### Pull updates without rewriting history

Use the [organization pull procedure](GIT_ACCESS.md#3-pull-the-organizations-latest-changes)
before editing and the [starter-update merge procedure](GIT_ACCESS.md#6-bring-in-starter-improvements-without-rewriting-history)
for upstream improvements. They cover both remote layouts, rejected pushes and
generated-configuration conflicts without rewriting published history.

## 6. Set up a project when you need one

Skip this section if you only want the organization foundation. When ready, add
the [project declaration](#include-a-project-now-or-add-one-later) through your
organization repository, approve the change and verify its repository/accounts.

F[ORG]E provides the repository and access handoff, **not** an application CDK app
or generated application pipeline. Each project supplies its own CDK application,
committed lockfile, pipeline, tests, approvals and release process. It also owns
runtime roles, ECR/image policies, artifacts, DNS and workload decommissioning.
The platform provisions no project CDK toolkits.

### Source access profiles

Run `pnpm profiles setup --project <key>` in the organization checkout to configure
and verify the [project account profiles](PROJECT_ACCOUNT_ACCESS.md#project-account-cli-setup),
including the [AuthorBridge → Author/SourceDeploy profiles](PROJECT_ACCOUNT_ACCESS.md#source-access-profiles).
Use Author for Git and SourceDeploy for initial source deployment; their exact
setup and privilege boundaries live in Project account access.
Project diagnostics is separate: after `--org-debug`, run
`pnpm profiles setup --project-debug <key>` as the diagnostics user. This does not
configure or authenticate Author, SourceDeploy or administrator profiles.
Never put management credentials into project code or pipeline configuration.

### Clone the project repository

Follow [Git Access → Project repositories](GIT_ACCESS.md#project-repositories)
for verified source-account Author access, clone/checkout, feature-branch pushes
and pull-request review/merge. That guide also covers project-owned pipeline
viewing and manual approvals using separate authorized access.

### Admin-run first install

A beta/prod administrator installs each project's pipeline once. From the
project's own CDK checkout, use SourceDeploy for the **source** account and each
target's **own authorized administrator credentials** for its bootstrap:

Set `PROJECT_KEY` to the project key whose profiles setup generated, for example
`export PROJECT_KEY='<project-key>'`. The operations below are an explicitly
authorized human first install, not actions performed by the local profile/log
helpers.

1. Check that `<project-key>-source-deploy` resolves to the intended source account:

   ```bash
   aws sts get-caller-identity --profile "${PROJECT_KEY}-source-deploy" --region "$HOME_REGION" --no-cli-pager
   ```

2. Bootstrap the source account for the project:

   ```bash
   npx cdk bootstrap aws://<source-account-id>/<home-region> --profile "${PROJECT_KEY}-source-deploy"
   ```

3. Bootstrap **each target account/region** the project pipeline deploys to,
   trusting the intended source account. For a beta target:

   ```bash
   npx cdk bootstrap aws://<beta-account-id>/<deploy-region> --profile "${PROJECT_KEY}-beta-admin" \
     --trust <source-account-id> \
     --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
   ```

   This is standard CDK Pipelines cross-account bootstrap. Review the broad
   deployment authority you are granting. A beta administrator is not automatically
   an administrator of prod or sibling targets: use each target's own administrator
   profile and repeat for every deployment region.

4. Deploy the project's pipeline stack into source:

   ```bash
   npx cdk deploy <project-pipeline-stack> --profile "${PROJECT_KEY}-source-deploy"
   ```

   Replace the stack placeholder with the stack defined by your project's CDK app.
   Its pipeline takes over subsequent application deployments and self-updates
   according to your project design. F[ORG]E does not deploy that project code.

Verify an actual project source change triggers the intended pipeline, deploys
the workload and respects the branch/access rules. Creating the repository and
accounts does not install an application. Project pipelines own their approvals;
the platform's ReleaseApprover only covers the organization pipeline.

Disabling project delivery fences the platform-provided bridge/source-role path
after IAM propagation. It does not revoke alternative administrator-created
roles or stop an independently managed application pipeline. Projects remain
responsible for decommissioning those resources.

## If something fails

Save the execution/stack IDs and inspect the failed action and CloudFormation
events. Follow [Recovery](RECOVERY.md) before retrying. Do not delete
inventory stacks, recreate account identities, weaken trust or repeatedly
rerun against failed/nonterminal stacks.

Removing a checkout or configuration does not close accounts or stop billing.
Workload teardown belongs to the project; account closure is a separate,
destructive [retirement procedure](RECOVERY.md#closing-an-account-90-day-window)
with a 90-day post-closure window. Nothing in this walkthrough requires teardown.

## Local development and packaging

For local development, with dependencies installed and configuration prepared:

```bash
pnpm config:check
pnpm exec tsc --noEmit
pnpm test
pnpm synth
pnpm org-forge:package -- --output dist/org-forge-template.zip
```

Tests include local CDK synthesis. A synth with an undiscovered placeholder root
is a management-only preview, not a deployable foundation. See
[placeholder-root synthesis](RECOVERY.md#placeholder-root-synth) for scope
details. Do not deploy those preview templates manually.

Packaging requires Git/zip, a clean tracked tree and a new output path. It rejects
selected symlinks and inserts a placeholder configuration without your personal
organization config or generated IDs. It is not a secrets scan. If starting from
an extracted archive rather than a clone, initialize Git and configure your author
before bootstrap; follow the same setup and commit steps above.
