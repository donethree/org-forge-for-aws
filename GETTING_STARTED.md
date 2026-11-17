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
[DNS recovery guidance](docs/RECOVERY.md#inactive-central-zones-after-dns-opt-out)
before disabling or migrating an existing zone.

Monthly budget thresholds default to **$1, $10 and $25**. You can override them
with `billing.monthlyThresholdsUsd` using positive USD amounts with at most two
decimal places, listed in ascending order without duplicates (for example,
`[5, 15, 30]`). Budget alerts email `billing.alertEmails`
directly. Before changing an existing budget's recipients, review the
[budget contact limitation](docs/ARCHITECTURE.md#operational-constraints).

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

For CLI inspection and later GitOps work, configure `org-infra-admin` locally.
If that profile already exists, inspect it first and do not overwrite an
unrelated account profile. These commands change only your local AWS config:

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
and the intended region on subsequent CLI commands. This does not switch your
browser's account.

For source or project administration, use separate names such as `source-admin`
or `beta-admin` with the target account's ID in `role_arn`, rather than changing
`org-infra-admin`. The AWS CLI obtains temporary credentials by assuming the
role; do not copy keys into your repository. Renew an expired upstream SSO login
with `aws sso login --profile management`. Role-chained sessions are limited to
one hour. [Account access](docs/ACCOUNT_ACCESS.md) explains access failures.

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
then follow [Recovery](docs/RECOVERY.md) rather than rerunning immediately.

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
[operational constraints](docs/ARCHITECTURE.md#operational-constraints).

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
events. Follow [Recovery](docs/RECOVERY.md) before retrying. Do not delete
inventory stacks, recreate account identities, weaken trust or repeatedly
rerun against failed/nonterminal stacks.

Removing a checkout or configuration does not close accounts or stop billing.
Workload teardown belongs to the project; account closure is a separate,
destructive [retirement procedure](docs/RECOVERY.md#closing-an-account-90-day-window)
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
[placeholder-root synthesis](docs/RECOVERY.md#placeholder-root-synth) for scope
details. Do not deploy those preview templates manually.

Packaging requires Git/zip, a clean tracked tree and a new output path. It rejects
selected symlinks and inserts a placeholder configuration without your personal
organization config or generated IDs. It is not a secrets scan. If starting from
an extracted archive rather than a clone, initialize Git and configure your author
before bootstrap; follow the same setup and commit steps above.
