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
git clone <your-repository-url> org-forge
cd org-forge
git remote set-url --push origin disabled
git remote -v
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

Replace `<your-repository-url>` with the starter repository URL you are using.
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

Choose the profile for the account and permissions you need:

- [org-infra-admin](#org-infra-admin) — organization repository and pipeline administration.
- [source-admin](#source-admin) — source-account administration.
- [Diagnostics profiles (read-only)](#diagnostics-profiles-read-only) — infrastructure inspection without admin access.

These commands change only your local `~/.aws/config`. If a profile already
exists, inspect it before making changes; do not overwrite an unrelated account
profile. Verify the selected account and role before using any profile. CLI
profiles do not switch your browser's account.

The admin profiles assume a member role through your `management` login and use
temporary credentials. Renew an expired upstream login with
`aws sso login --profile management`; role-chained sessions are limited to one
hour. Never copy access keys into your repository. Diagnostics uses direct SSO
instead of this admin-role chain. [Account access](ACCOUNT_ACCESS.md) explains
access failures.

#### org-infra-admin

Use this profile for org-infra CLI inspection, the first organization-pipeline
approval lookup and later GitOps work. First look up org-infra's account ID:

```bash
ORG_INFRA_ACCOUNT_ID="$(aws cloudformation describe-stacks \
  --stack-name OrgForgeBootstrapStack \
  --profile management --region "$HOME_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='OrgInfraAccountId'].OutputValue | [0]" \
  --output text --no-cli-pager)"
```

Check that `ORG_INFRA_ACCOUNT_ID` is the intended 12-digit ID. Stop if the lookup
fails or returns `None` or an empty value. Then configure the profile:

```bash
aws configure set role_arn "arn:aws:iam::${ORG_INFRA_ACCOUNT_ID}:role/OrganizationAccountAccessRole" --profile org-infra-admin
aws configure set source_profile management --profile org-infra-admin
aws configure set region "$HOME_REGION" --profile org-infra-admin
aws configure set output json --profile org-infra-admin
aws sts get-caller-identity --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
```

The returned `Account` must be org-infra's ID and `Arn` must contain
`assumed-role/OrganizationAccountAccessRole/`. Include `--profile org-infra-admin`
and the intended region on subsequent CLI commands.

#### source-admin

Use this profile when you need to administer the source account. Configure it
once the source account exists, and wait for the foundation installation to
succeed before using its repositories or project resources. Look up its ID
from the management account's bootstrap stack:

```bash
SOURCE_ACCOUNT_ID="$(aws cloudformation describe-stacks \
  --stack-name OrgForgeBootstrapStack \
  --profile management --region "$HOME_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='SourceAccountId'].OutputValue | [0]" \
  --output text --no-cli-pager)"
```

Check that `SOURCE_ACCOUNT_ID` is the intended 12-digit source account ID. Stop
if the lookup fails or returns `None` or an empty value. Then configure and
verify the profile:

```bash
aws configure set role_arn "arn:aws:iam::${SOURCE_ACCOUNT_ID}:role/OrganizationAccountAccessRole" --profile source-admin
aws configure set source_profile management --profile source-admin
aws configure set region "$HOME_REGION" --profile source-admin
aws configure set output json --profile source-admin
aws sts get-caller-identity --profile source-admin --region "$HOME_REGION" --no-cli-pager
```

The returned `Account` must be source's ID and `Arn` must contain
`assumed-role/OrganizationAccountAccessRole/`. Use `--profile source-admin`
explicitly for source-account administrative tasks, not `org-infra-admin`.

This is full source-account administration, not repository-only access. For
project Git work and initial pipeline installation, use the separate
[Author/SourceDeploy profiles](#source-access-profiles). A project administrator
uses that project's own `beta-admin` or prod profile, not this source admin
profile, as the starting point for its bridge.

#### Diagnostics profiles (read-only)

Use these profiles to inspect infrastructure without administrator access.
They select the **`OrgForgeDiagnostics`** permission set directly through SSO.
They are available only after [enabling diagnostics](#read-only-diagnostics),
the entire organization-pipeline execution succeeds and an administrator adds
your user to the diagnostics group. They cannot approve the first installation.

Add profiles to your local `~/.aws/config`, using your real account IDs and existing
portal URL. These are nonsecret coordinates, not access keys. Avoid overwriting
profiles used for another organization. You can reuse an existing named SSO
session if its portal and Identity Center region match:

```ini
[sso-session org-forge-debug]
sso_start_url = <existing-organization-portal-url>
sso_region = <identity-center-region>
sso_registration_scopes = sso:account:access

[profile management-debug]
sso_session = org-forge-debug
sso_account_id = <management-account-id>
sso_role_name = OrgForgeDiagnostics
region = <home-region>
output = json

[profile org-infra-debug]
sso_session = org-forge-debug
sso_account_id = <org-infra-account-id>
sso_role_name = OrgForgeDiagnostics
region = <home-region>
output = json

[profile source-debug]
sso_session = org-forge-debug
sso_account_id = <source-account-id>
sso_role_name = OrgForgeDiagnostics
region = <home-region>
output = json

[profile app-beta-debug]
sso_session = org-forge-debug
sso_account_id = <app-beta-account-id>
sso_role_name = OrgForgeDiagnostics
region = <target-region>
output = json
```

Create an analogous `dns-debug` profile if DNS is enabled, and one profile per
prod account and each named sandbox (for example, `app-dev-alice-debug`). A profile
always identifies one account; it does not switch automatically between a
project's environments. The SSO region and workload region can differ. These
profiles use direct SSO credentials: no `role_arn`, `source_profile` or admin-role
chain is needed. Do not commit this file or your SSO caches.

Sign in and explicitly select both profile and region for diagnostic commands:

```bash
aws sso login --profile management-debug --region <home-region>
aws --profile management-debug --region <home-region> sts get-caller-identity
aws --profile org-infra-debug --region <home-region> codepipeline get-pipeline-state --name OrgForgeOrganizationPipeline
```

Check that the caller is the intended account and its assumed role is
`AWSReservedSSO_OrgForgeDiagnostics_...`. A profile name alone does not prove
read-only access. Scripts should validate the expected account/role, paginate
list results and stop on a mismatch or denial. Never fall back to default,
environment or administrator credentials to get past an error. If an allowed
read is denied, check the caller, target account/region and service's account-level
restrictions before requesting any permission change.

Account sessions last **one hour**. The CLI can refresh them while your SSO login
is valid; this does not mean you must sign in interactively every hour. MFA and
portal session policies remain your organization's responsibility. See
[diagnostics scope and privacy](#read-only-diagnostics) for the access limits.

### Approve the named execution

1. Copy the **pipeline name and execution ID** from bootstrap's pending message.
   The pipeline is **`OrgForgeOrganizationPipeline` in org-infra**, not source
   or management.
2. In org-infra's home region, open **CodePipeline → Pipelines →
   OrgForgeOrganizationPipeline → Execution**. Select that **exact execution ID**.
3. Check its source commit and configuration changes. In your unchanged original
   checkout, `git rev-parse HEAD` shows the seeded revision, including any
   generated-file commit bootstrap made.
4. Open **Foundation → ApproveFoundation → Review**. Confirm the revision under
   **Revisions**, enter a review comment, choose **Approve**, then **Submit**.
   Do not choose **Release change**, start another execution or approve a
   different revision to get past the pause.
5. **Wait for the entire named execution to show Succeeded**, including the
   post-approval **Reconcile** action. Accepting an approval is not completion:
   account and foundation changes continue afterward. Do not rerun bootstrap
   while the execution is **In progress**.

If it fails, capture the failed action, execution ID and CloudFormation events,
then follow [Recovery](RECOVERY.md) rather than rerunning immediately.

You can inspect the execution without approving it from the CLI:

```bash
PIPELINE_EXECUTION_ID='REPLACE_WITH_EXECUTION_ID_FROM_BOOTSTRAP'
aws codepipeline get-pipeline-execution \
  --pipeline-name OrgForgeOrganizationPipeline \
  --pipeline-execution-id "$PIPELINE_EXECUTION_ID" \
  --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
```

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

For direct CLI SSO access after an assignment exists:

```bash
aws configure sso --profile org-infra-sso
aws sso login --profile org-infra-sso
aws sts get-caller-identity --profile org-infra-sso --region "$HOME_REGION" --no-cli-pager
```

Use your existing portal URL and Identity Center region; choose **org-infra** and
your assigned permission set. Set your home region as the default client region.
This direct SSO profile is separate from the management-backed `org-infra-admin`
profile. You may use an appropriately authorized SSO profile for ongoing work;
substitute its name in the commands below.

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

**What you can read from logs:** only verified CodeBuild log groups belonging to
`OrgForgeOrganizationPipeline` in org-infra (including Synth, self-mutation and
Reconcile). Application build/runtime logs are excluded, even if similarly named.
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

Configure the [diagnostics CLI profiles](#diagnostics-profiles-read-only) after
enablement and group enrollment. Their setup is documented once under
**Configure member CLI profiles**, alongside the admin profiles.

#### Privacy and disabling access

Read-only does not mean nonsensitive. Templates, outputs, policies, account
names/emails, build environment variables, pipeline configuration and platform
logs may contain sensitive information. `logs:Unmask` is not permitted, but not
all sensitive data is necessarily masked. Restrict membership, redact output
before sharing and do not publish diagnostic snapshots.

Set `identity.permissions.diagnostics.enabled` to `false` (or omit `permissions`
or `diagnostics`) and reconcile normally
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

Using the authorized `org-infra-admin` profile from
[member CLI profiles](#configure-member-cli-profiles), confirm the caller account
is org-infra, then clone the **exact URL printed by bootstrap** into a new folder:

```bash
aws sts get-caller-identity --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin --region "$HOME_REGION" codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <printed-organization-clone-url> org-forge-organization
```

The helper uses the `HOME_REGION` you exported in step 1; set it again if you
open a new terminal. Unlike the starter checkout, this clone's `origin` is your intended organization
push destination: **do not disable its push URL**.

### Change, review and push

For your first change, a budget threshold is a simple example. Avoid changing
budget recipients without planning the migration described in
[operational constraints](ARCHITECTURE.md#operational-constraints).

```bash
cd org-forge-organization
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
pnpm install --frozen-lockfile
# Edit config/organization.config.ts, then:
pnpm config:check
pnpm exec tsc --noEmit
git add config/organization.config.ts
git diff --cached
git commit -m "Update organization configuration"
git remote get-url --all origin
git remote get-url --push --all origin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin --region "$HOME_REGION" codecommit credential-helper $@' \
    -c credential.UseHttpPath=true push origin HEAD:refs/heads/main
```

Before pushing, check that every effective fetch/push URL points to the intended
org-infra repository, including any Git URL rewrites. Use the same command-local
helper/profile for later Git operations instead of changing a global credential
helper. Review the exact execution for your new commit using
[the approval steps](#approve-the-named-execution), then wait for it to succeed.
For these routine GitOps changes, **do not rerun bootstrap afterward**.

Add future projects or environments through this same configuration workflow.
F[ORG]E reconciles the foundation while preserving existing account identities.

### Pull updates without rewriting history

Before editing in a shared organization clone, pull the organization's latest
changes with the same helper:

```bash
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin --region "$HOME_REGION" codecommit credential-helper $@' \
    -c credential.UseHttpPath=true pull --no-rebase origin main
```

To bring in starter improvements, add or use a separate starter remote and merge
its changes; do not replace the organization remote. Never rebase published
commits or force-push. Resolve generated-config conflicts by preserving
AWS-managed values; never overwrite them with starter placeholders.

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

For a project with beta or prod enabled, its administrator reaches source using
this temporary-credential chain:

```text
beta/prod administrator → project AuthorBridge → source Author OR SourceDeploy
```

`beta-admin` means an existing authorized administrator profile for that beta
account. It can be direct Identity Center `OrganizationAdmin` access or a member
role profile. For the latter, use the following in your local `~/.aws/config`,
following the [member-profile guidance](#configure-member-cli-profiles):

```ini
[profile beta-admin]
source_profile = management
role_arn = arn:aws:iam::<beta-account-id>:role/OrganizationAccountAccessRole
region = <home-region>
```

Verify the account before configuring the source profiles:

```bash
aws sts get-caller-identity --profile beta-admin --region "$HOME_REGION" --no-cli-pager
```

Find the actual bridge ARN through the beta/prod account's project bridge stack:
open its **Resources**, select the AuthorBridge IAM role and copy its ARN. Find
`OrgForgeSourceDeploymentRoleArn` in the project's source foundation stack
outputs. Use those ARNs and their actual shared `OfD<token>` prefix; do not guess
the token or use a different project's roles. Then add these local profiles:

```ini
[profile project-bridge]
source_profile = beta-admin
role_arn = arn:aws:iam::<beta-account-id>:role/OfD<token>-AuthorBridge
region = <home-region>

[profile project-source-author]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-Author
region = <home-region>

[profile project-source-deploy]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-SourceDeploy
region = <home-region>
```

Each `source_profile` supplies temporary credentials to assume the next role.
These profiles select existing roles; they do not grant permissions or require
manual IAM edits. A prod administrator uses the corresponding prod bridge.
Installation-wide OrgAdmins can alternatively use their existing source admin
session.

Use **Author for Git**, and **SourceDeploy for source bootstrap and initial
pipeline deployment**. The Author role cannot deploy or assume SourceDeploy.
SourceDeploy is intentionally administrative in the **shared source account**;
it is not an enforced per-project isolation boundary. Do not use it to bypass
repository review or protected-branch rules.

Never put management credentials into project code or pipeline configuration.
Management may be the upstream login for your local member profile, but project
commands must select the intended project role. Machine pipelines use their own
deployment roles, not your human management session.

### Clone the project repository

Confirm the source caller account/role, then clone the project's source-account
repository using Author credentials:

```bash
aws sts get-caller-identity --profile project-source-author --region "$HOME_REGION" --no-cli-pager
git -c credential.helper= \
    -c 'credential.helper=!aws --profile project-source-author --region "$HOME_REGION" codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <project-repository-clone-url> app
```

Use the same command-local helper/profile for subsequent Git operations. Add
your project's CDK app and follow the protected branch's review/merge process.

### Admin-run first install

A beta/prod administrator installs each project's pipeline once. From the
project's own CDK checkout, use SourceDeploy for the **source** account and each
target's **own authorized administrator credentials** for its bootstrap:

1. Check that `project-source-deploy` resolves to the intended source account:

   ```bash
   aws sts get-caller-identity --profile project-source-deploy --region "$HOME_REGION" --no-cli-pager
   ```

2. Bootstrap the source account for the project:

   ```bash
   npx cdk bootstrap aws://<source-account-id>/<home-region> --profile project-source-deploy
   ```

3. Bootstrap **each target account/region** the project pipeline deploys to,
   trusting the intended source account. For a beta target:

   ```bash
   npx cdk bootstrap aws://<beta-account-id>/<deploy-region> --profile beta-admin \
     --trust <source-account-id> \
     --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess
   ```

   This is standard CDK Pipelines cross-account bootstrap. Review the broad
   deployment authority you are granting. A beta administrator is not automatically
   an administrator of prod or sibling targets: use each target's own administrator
   profile and repeat for every deployment region.

4. Deploy the project's pipeline stack into source:

   ```bash
   npx cdk deploy <project-pipeline-stack> --profile project-source-deploy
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
