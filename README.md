# F[ORG]E

Manage your AWS organization from a TypeScript configuration. F[ORG]E creates
accounts, repositories and access, then keeps them in sync through a GitOps
pipeline. Commit a configuration change, review it and approve the rollout.

## What it supports

- **Organizational units (OUs)** — organize foundation and project accounts.
- **Account provisioning** — create foundation accounts and project beta, prod
  and named sandbox accounts.
- **Repositories** — create CodeCommit repositories with protected branches and
  project-specific author access.
- **IAM Identity Center** — configure directory groups, permission sets, account
  assignments and delegated administration.
- **Service control policies (SCPs)** — apply organization guardrails.
- **Budgets** — set monthly spending thresholds and email alerts.
- **DNS** — optionally create parent Route 53 hosted zones.
- **GitOps** — reconcile organization changes through an approval-gated pipeline.
- **Account retirement** — close inactive project accounts after their workloads
  have been decommissioned.

## How it fits together

| Account | Purpose |
| --- | --- |
| Management | Owns the AWS organization, OUs, accounts and organization policies. |
| org-infra | Hosts the organization repository, GitOps pipeline and delegated Identity Center administration. |
| source | Hosts project repositories and their project-owned delivery pipelines. |
| dns (optional) | Hosts parent DNS zones. |
| Project accounts | Run beta, prod and sandbox workloads. |

F[ORG]E provides the organization foundation. Each project brings its own CDK
application, delivery pipeline, workloads and ECR push/pull permissions.
The organization pipeline uses AWS-managed artifact encryption; projects choose
their own encryption settings.

## Getting started

### Prerequisites

- Patched **Node 22.13+**, **pnpm 11.10.0**, Git and AWS CLI v2.
- A management-account administrator profile named `management` ([setup below](#create-the-management-profile));
  enable root MFA and use non-root credentials.
- An AWS organization with **ALL features**. A standalone account becomes its
  management account when you [create the organization](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_org_create.html).
- Verify `SERVICE_CONTROL_POLICY` is **ENABLED** on the organization root, or enable it.
- If using Identity Center, enable an **organization instance** in your home region.
  Choose **Single-Region instance** with the default **AWS owned key** to avoid
  Identity Center KMS charges.
- Unique, working email addresses for new accounts, including support for the
  foundation accounts' plus-addressed aliases.
- A default-enabled home region supporting CodeCommit, CodePipeline, CodeBuild
  and your Identity Center setup; the example uses `us-west-2`.

Use a dedicated management account. F[ORG]E creates new member accounts; it does
not migrate existing accounts or workloads.

### Create the management profile

Use IAM Identity Center for temporary credentials without creating long-lived
access keys. After the organization and Identity Center instance are ready, use
an administrator console session for this setup (root console access is fine if
that's all you have):

1. In the Identity Center console, create your user and complete the email
   invitation, password and MFA setup.
2. Under **Permission sets**, create `BootstrapAdministrator` using the AWS-managed
   **AdministratorAccess** policy. Keep it separate from org-forge's managed
   permission sets.
3. Under **AWS accounts**, select your **management account**, choose **Assign
   users or groups**, and assign your user the `BootstrapAdministrator` permission
   set. Wait for provisioning to finish.

Then run this on your computer:

```bash
aws configure sso --profile management
```

Use these wizard settings:

| Prompt | Value |
| --- | --- |
| SSO session name | `management-sso` |
| SSO start URL | AWS access portal URL from the Identity Center dashboard |
| SSO region | Region where you enabled Identity Center |
| SSO registration scopes | `sso:account:access` |
| AWS account | Your management account ID |
| IAM role | `BootstrapAdministrator` |
| Default client region | Your home region, such as `us-west-2` |
| Output format | `json` |

Sign in with your Identity Center user when the browser opens. The wizard saves
the profile in `~/.aws/config`. Log in and check the selected account:

```bash
aws sso login --profile management
aws sts get-caller-identity --profile management
```

The returned `Account` must be your management account ID. Repeat `aws sso login`
when your session expires; never put credentials in this repository.
If you already have a non-root administrator profile for this account, you can
use its name with `--profile` instead. See the [AWS setup walkthrough](https://docs.aws.amazon.com/singlesignon/latest/userguide/get-started-assign-account-access-admin-user.html)
and [CLI SSO guide](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html)
for console details.

### 1. Clone and install

```bash
git clone <your-repository-url> org-forge
cd org-forge
git remote set-url --push origin disabled
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
aws sts get-caller-identity --profile management
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

Confirm the returned AWS account ID is your intended management account.

Disable pushes to the starter repository **before making organization-specific
changes**. The command above changes only this clone's `origin` push URL, guarding
against accidentally publishing your local configuration with `git push` or
`git push origin`. Fetching and pulling updates from `origin` still work; bootstrap
uses the separate `codecommit` remote for the organization repository. Verify with
`git remote -v`: `origin` should retain its fetch URL and show `disabled` for push.
This is an accidental-push guard, not a security boundary or a secrets scan.
Do not apply it to the CodeCommit clone in step 5, where `origin` is the intended
organization push destination.

### 2. Configure the organization and projects

Edit `config/organization.config.ts`. This example creates org-infra, source and
one project's beta account. Replace every uppercase placeholder with your values.
Use `projects: []` if you only want the foundation accounts initially.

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

Foundation emails become `aws+org-infra@YOUR_EMAIL_DOMAIN` and
`aws+source@YOUR_EMAIL_DOMAIN`. Project account emails are explicit and must not
already belong to AWS accounts. Set `billing.alertEmails` to at most ten unique
recipients.

Add prod or named sandbox environments as needed. Keep project keys and account
names/emails stable. For an account-only project, use `repository: false` and omit
delivery or set it to disabled.

Validate and commit your configuration:

```bash
pnpm config:check
pnpm exec tsc --noEmit
git add config/organization.config.ts
git diff --cached
git commit -m "Configure organization and projects"
git status --short
```

Commit all intended source and imports, keep credentials out of Git and leave a
clean working tree. Bootstrap manages `config/organization.generated.ts` for you.

### 3. Install the foundation

Preflight checks your setup without changing AWS resources. Bootstrap creates the
accounts, repository and organization pipeline. These resources incur AWS charges.
Check any existing `codecommit` remote's fetch and push URLs before bootstrap.

```bash
pnpm org-forge:preflight -- --profile management --bootstrap
pnpm org-forge:bootstrap -- --profile management
```

Follow the command's output:

| Result | Next step |
| --- | --- |
| `awaiting-prerequisites` (exit 3) | Complete the named setup step and rerun bootstrap. |
| `awaiting-approval` (exit 3) | Approve the named execution, wait for its overall status to show **Succeeded**, then rerun bootstrap with unchanged source. |
| `control-plane-installed` (exit 0) | Continue with account access and project setup below. |

**When bootstrap waits for approval:**

1. Copy the **pipeline name and execution ID** from the `pending` message.
2. Follow [Child-account access](docs/ACCOUNT_ACCESS.md) to find org-infra's ID and
   open its console: sign in as your **management administrator**, then **Switch
   role** to org-infra's `OrganizationAccountAccessRole`. The guide includes exact
   CLI commands for account lookup and a named role profile. Do not wait for
   Identity Center assignments that this execution has not created yet.
3. In org-infra's **home region**, open **CodePipeline →
   OrgForgeOrganizationPipeline → Execution** and select the **named execution**.
   Review its source commit/configuration, then open **Foundation →
   ApproveFoundation → Review**, choose **Approve** and **Submit**. See the
   [full approval walkthrough](docs/ACCOUNT_ACCESS.md#4-approve-the-bootstrap-pipeline).
   Do not start a new execution or approve a different revision.
4. **Wait for that entire pipeline execution to show Succeeded**, including the
   post-approval **Reconcile** action. Approval being accepted is not completion:
   foundation resources are still being created/updated. Do not rerun bootstrap
   while the execution is **In progress**. If it fails, inspect the failed action
   and follow [Recovery](docs/RECOVERY.md) instead of rerunning immediately.
5. Only after **Succeeded**, rerun from the same checkout with unchanged source:

   ```bash
   pnpm org-forge:bootstrap -- --profile management
   ```

Keep the source unchanged to resume the same revision; a new commit may need
another approval. Don't run bootstrap, retirement or organization pipeline
changes concurrently.

If you want bootstrap to create the organization instead of creating it in the
console, use `pnpm org-forge:bootstrap -- --profile management --create-organization`.
This flag is only for bootstrap, not preflight.

### 4. Set up access

Once the organization pipeline completes:

- Check that the configured accounts and OUs exist in Organizations.
- If using Identity Center, enroll users and group memberships. F[ORG]E handles
  delegated administration, groups, permission sets and account assignments.
  Use [console or CLI account access](docs/ACCOUNT_ACCESS.md#5-ongoing-access-through-identity-center)
  to sign in with the resulting assignments.
- Find the `organization` repository and `OrgForgeOrganizationPipeline` in org-infra.
- Find your project repositories in source and use the
  [source access profiles](#source-access-profiles) below for repository access.

For application delivery, follow the
[admin-run first install](#admin-run-first-install-per-project-once). Use project
credentials, not management credentials, in project code and pipelines.

### 5. Use the organization repository for ongoing changes

Make future configuration changes in org-infra's `organization` repository.
Configure an authorized `org-infra-admin` profile using the
[child-account CLI instructions](docs/ACCOUNT_ACCESS.md#3-cli-assume-the-child-role-with-a-named-profile).
Confirm the caller account is org-infra, then clone the URL printed by bootstrap:

```bash
aws sts get-caller-identity --profile org-infra-admin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <printed-organization-clone-url> org-forge-organization
```

Edit the configuration, validate it and review your changes. Check that all fetch
and push URLs point to the intended org-infra repository before pushing.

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

Follow the [approval walkthrough](docs/ACCOUNT_ACCESS.md#4-approve-the-bootstrap-pipeline)
for the resulting organization pipeline execution. Add future projects through
the same configuration workflow; initial bootstrap is not needed for routine changes.
For interrupted or failed runs, see [Recovery](docs/RECOVERY.md).

## Local development and packaging

With dependencies installed and configuration prepared:

```bash
pnpm config:check
pnpm exec tsc --noEmit
pnpm test
pnpm synth
pnpm org-forge:package -- --output dist/org-forge-template.zip
```

Tests include local CDK synthesis. Packaging requires Git/zip, a clean tracked
tree and a new output path. The archive includes a placeholder configuration,
without your organization config or generated account IDs.

## Admin-run first install (per project, once)

A beta or prod account administrator installs each project's CDK pipeline once.
F[ORG]E provisions no project CDK toolkits; the project's CDK app owns its pipeline
and deployment resources.

Use [Child-account access](docs/ACCOUNT_ACCESS.md) to open the target account's
administrator console or configure its CLI profile before starting.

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

## Retiring an account

Disable the project environment, let the organization pipeline apply the change,
and decommission its workloads, DNS and delivery pipeline. Then request closure:

```bash
pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --profile management
```

Removing an account from configuration does not close it. Management and foundation
accounts cannot be retired. See [account closure and recovery](docs/RECOVERY.md#closing-an-account-90-day-window)
for the AWS 90-day closure window and recovery steps.

## Budgets and optional DNS

Monthly budget alerts default to **$1, $10 and $25**. Override them with
`billing.monthlyThresholdsUsd`; alerts email `billing.alertEmails` directly.

To create parent hosted zones, enable the DNS foundation account, set
`dns.createHostedZone: true` and list your `dns.parentDomains`. Apply the resulting
`ParentZoneNameservers*` values at your registrar. Project CDK manages application DNS.

## Documentation

- [Quickstart](docs/QUICKSTART.md) — installation and your first project.
- [Child-account access](docs/ACCOUNT_ACCESS.md) — console/CLI login and pipeline approval.
- [Architecture](docs/ARCHITECTURE.md) — account layout, access and deployment design.
- [Recovery](docs/RECOVERY.md) — interrupted runs and account retirement.

One organization repository per AWS organization. This community template is not
affiliated with AWS or a replacement for AWS Control Tower; choose Control Tower
if you need an AWS-managed landing zone.
