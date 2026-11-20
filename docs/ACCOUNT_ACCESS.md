# Account access

AWS calls a child account a **member account**. In F[ORG]E, org-infra, source,
optional DNS and project accounts are all member accounts. Management is the
organization's management account, not a place to run project code.

Choose the setup section for the accounts you need:

- [Foundation account CLI setup](#foundation-account-cli-setup) — management,
  org-infra, source and optional DNS; administrator and diagnostics profiles.
- [Project account CLI setup](#project-account-cli-setup) — beta, prod and named
  sandboxes; account access, diagnostics and project source-role profiles.

Initial management-account preparation remains in [Prerequisites](PREREQUISITE.md#5-create-the-management-profile).
[Getting started](GETTING_STARTED.md) covers installation, console role switching,
pipeline approval, user enrollment and diagnostics enablement.
[Git Access](GIT_ACCESS.md) covers repository clone/push workflows and pipeline
viewing/approval separately for the organization and projects.

## Choose the access path for your task

| Task | Access path | Instructions |
| --- | --- | --- |
| Initial organization installation | Management administrator (`BootstrapAdministrator` with the default SSO setup) | [Prerequisites](PREREQUISITE.md#5-create-the-management-profile) |
| First pipeline approval, before member SSO assignments exist | Management administrator assumes org-infra's `OrganizationAccountAccessRole` | [Open org-infra](GETTING_STARTED.md#open-org-infra-before-identity-center-access-is-available) |
| Org-infra CLI administration | `org-infra-admin`, or an assigned direct SSO profile | [org-infra-admin setup](#org-infra-admin) |
| Source CLI administration | `source-admin`, or an assigned direct SSO profile | [source-admin setup](#source-admin) |
| Routine organization approval | Org-infra `ReleaseApprover` for `ReleaseApprovers`, or authorized `OrganizationAdmin` | [Organization pipeline access and approval](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline) |
| Routine account access | Account and permission set assigned through Identity Center | [Enroll people](GETTING_STARTED.md#enroll-people-in-identity-center) |
| Read-only foundation diagnostics | Dedicated `OrgForgeDiagnostics` group and direct account-specific SSO profiles | [Foundation diagnostics profiles](#foundation-diagnostics-profiles-read-only) and [scope](GETTING_STARTED.md#read-only-diagnostics) |
| Project account access and diagnostics | Account-specific assigned SSO permission set | [Project account CLI setup](#project-account-cli-setup) |
| Organization repository work | Authorized org-infra Git profile | [Organization repository](GIT_ACCESS.md#organization-repository) |
| Project repository work | Beta/prod administrator → project AuthorBridge → source Author | [Source access profiles](#source-access-profiles), then [Project repositories](GIT_ACCESS.md#project-repositories) |
| Project pipeline review and approval | Separately authorized project viewer/approver, not Author or the platform ReleaseApprover | [Project pipeline access](GIT_ACCESS.md#4-find-and-inspect-the-project-pipeline) and [approval](GIT_ACCESS.md#5-review-and-approve-project-pipeline-actions) |
| Initial project pipeline installation | Beta/prod administrator → project AuthorBridge → source SourceDeploy | [Admin-run first install](GETTING_STARTED.md#admin-run-first-install) |

`OrganizationAccountAccessRole` is the administrator role AWS Organizations
creates in **new** member accounts. It is not automatically created in invited
accounts. Both source permissions and the destination role's trust must allow
assumption; SCPs and explicit denies still apply.

CLI profiles select credentials; they do not grant permissions. A CLI login does
not switch your browser session. Keep separate names for different accounts and
check the returned caller account/role before an operation. Role-chained sessions
have a one-hour limit, and the upstream login must remain valid for refresh.

Profile setup changes only your local `~/.aws/config`, not AWS permissions. If a
profile already exists, inspect it first; do not overwrite an unrelated account
profile. Do not commit this file, SSO caches or access keys. Use placeholders
below only as a guide: replace them with your existing portal, account IDs and
regions, without changing your organization's generated configuration.

Set your organization's actual home region for the commands below, including
when you open a new terminal:

```bash
export HOME_REGION='<home-region>'
```

## Foundation account CLI setup

These profiles cover management, org-infra, source and optional DNS. Use an
administrator profile only for authorized administrative work; use diagnostics
for infrastructure inspection.

### Management administrator

Create or reuse the **`management`** profile using the
[management profile prerequisite](PREREQUISITE.md#5-create-the-management-profile).
It selects the management account's separate `BootstrapAdministrator` permission
set in the default setup. Keep that administrator login separate from the
`management-debug` diagnostics profile below.

Renew the login and verify it before using it as the upstream identity for a
member administrator profile:

```bash
aws sso login --profile management --region "$HOME_REGION"
aws sts get-caller-identity --profile management --region "$HOME_REGION" --no-cli-pager
```

The returned `Account` must be management's ID; with the prerequisite SSO setup,
the `Arn` must contain `AWSReservedSSO_BootstrapAdministrator_`. If you use another
authorized non-root administrator, verify its expected role and substitute its
profile name in the administrator examples. Never run application code with
management credentials.

### org-infra-admin

Use this profile for org-infra administration, the first organization-pipeline
approval lookup and later GitOps work. It assumes the member administrator role
through `management`, even before member Identity Center assignments exist.
Look up org-infra's account ID from management's bootstrap stack:

```bash
ORG_INFRA_ACCOUNT_ID="$(aws cloudformation describe-stacks \
  --stack-name OrgForgeBootstrapStack \
  --profile management --region "$HOME_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='OrgInfraAccountId'].OutputValue | [0]" \
  --output text --no-cli-pager)"
```

Check that `ORG_INFRA_ACCOUNT_ID` is the intended 12-digit ID. Stop if the lookup
fails or returns `None` or an empty value. Then configure and verify the profile:

```bash
aws configure set role_arn "arn:aws:iam::${ORG_INFRA_ACCOUNT_ID}:role/OrganizationAccountAccessRole" --profile org-infra-admin
aws configure set source_profile management --profile org-infra-admin
aws configure set region "$HOME_REGION" --profile org-infra-admin
aws configure set output json --profile org-infra-admin
aws sts get-caller-identity --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
```

The returned `Account` must be org-infra's ID and `Arn` must contain
`assumed-role/OrganizationAccountAccessRole/`. Include `--profile org-infra-admin`
and the intended region explicitly on subsequent org-infra commands.

### source-admin

Use this profile for full source-account administration, not repository-only
access. Configure it once source exists; wait for the foundation installation
to succeed before using its repositories or project resources. Look up the ID:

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
`assumed-role/OrganizationAccountAccessRole/`. Use `--profile source-admin`, not
`org-infra-admin`, for source administrative tasks. Project repository work uses
the separate [Author/SourceDeploy profiles](#source-access-profiles).

### Direct SSO for routine foundation access

After [enrollment](GETTING_STARTED.md#enroll-people-in-identity-center), you can
use a direct account-specific SSO profile instead of chaining through management:

```bash
aws configure sso --profile org-infra-sso
aws sso login --profile org-infra-sso --region "$HOME_REGION"
aws sts get-caller-identity --profile org-infra-sso --region "$HOME_REGION" --no-cli-pager
```

Choose your existing portal URL and Identity Center region, **org-infra** and
your assigned permission set (for example, `OrganizationAdmin` for an authorized
OrgAdmins member or `ReleaseApprover` for an assigned approver). Set the default
client region to your home region and output to `json`. Check the returned
account ID and expected `AWSReservedSSO_<permission-set>_...` role. An approver
profile is not a replacement for administrator or Git credentials. Use separate
profiles for other accounts/permission sets; substitute an appropriately
authorized profile in the walkthrough's commands when using direct SSO.

### Foundation diagnostics profiles (read-only)

#### Prerequisites

1. [Enable diagnostics](GETTING_STARTED.md#read-only-diagnostics) through the
   organization pipeline and wait for the **entire execution**, including
   **Reconcile**, to show **Succeeded**.
2. An Identity Center administrator adds your user to **OrgForgeDiagnostics**.
   No `OrgAdmins` membership is required. For an isolated permissions test, use
   a user assigned only diagnostics access.
3. Sign in to your existing AWS access portal as that user and confirm
   **OrgForgeDiagnostics** appears under management, org-infra and source.

These profiles cannot approve the first installation. They use direct SSO
credentials: no `role_arn`, `source_profile` or administrator-role chain.

#### Configure the three profiles

Run the AWS CLI v2 wizard for management first:

```bash
aws configure sso --profile management-debug
```

| Prompt | Answer |
| --- | --- |
| SSO session name | `org-forge-debug` (or reuse an existing session with the same portal and Identity Center region) |
| SSO start URL | Your existing AWS access portal URL |
| SSO region | Your existing Identity Center region |
| SSO registration scopes | Accept `sso:account:access` |
| AWS account | Management |
| IAM role | **OrgForgeDiagnostics**, not `BootstrapAdministrator` or `OrganizationAdmin` |
| Default client region | Your home region |
| Output format | `json` |

Complete the browser sign-in as the diagnostics user. The **Identity Center
region can differ from the workload region**: the SSO region belongs to your
existing directory; the default client region selects where service calls run.

Then configure the other profiles, one at a time:

```bash
aws configure sso --profile org-infra-debug
aws configure sso --profile source-debug
```

For both, **reuse the `org-forge-debug` SSO session**. The CLI may offer it as an
existing session instead of asking again for the portal and SSO region. Select
**org-infra** for `org-infra-debug` and **source** for `source-debug`; choose
**OrgForgeDiagnostics**, your home region and `json` for each. A shared session
does not merge permissions or switch account IDs automatically.

If DNS is enabled, configure `dns-debug` the same way, selecting its actual DNS
account ID and **OrgForgeDiagnostics**. Project profiles belong in the
[project diagnostics section](#project-diagnostics-profiles-read-only).

#### Verify the callers and an allowed read

```bash
aws sts get-caller-identity --profile management-debug --region "$HOME_REGION" --no-cli-pager
aws sts get-caller-identity --profile org-infra-debug --region "$HOME_REGION" --no-cli-pager
aws sts get-caller-identity --profile source-debug --region "$HOME_REGION" --no-cli-pager
```

For **each** result, check that `Account` is the intended account and `Arn`
contains `AWSReservedSSO_OrgForgeDiagnostics_`. A profile name alone does not prove
read-only access. Stop if either check fails; do not retry using administrator,
default or environment credentials to get past a denial.

Then test org-infra's organization-pipeline metadata read:

```bash
aws codepipeline get-pipeline-state \
  --name OrgForgeOrganizationPipeline \
  --profile org-infra-debug --region "$HOME_REGION" \
  --query 'stageStates[].{Stage:stageName,Status:latestExecution.status}' \
  --output table --no-cli-pager
```

A stage table confirms this read works; it does **not** verify every permission
or denial. Do not attempt writes or deployments to test read-only access. For
the precise metadata/log boundaries and explicit denies, see the
[policy reference](DIAGNOSTICS_POLICY.md). Only verified organization-pipeline
log contents in org-infra are allowed, not application logs or data. Treat
diagnostic output as sensitive; redact it before sharing. Scripts must check
account/role, paginate list results and stop on a mismatch or denial.

Account sessions last **one hour**. The CLI can refresh them while your shared
SSO login is valid; you need not sign in interactively every hour. When the SSO
login expires, renew it using any profile in that session:

```bash
aws sso login --profile management-debug --region "$HOME_REGION"
```

The other diagnostics profiles reuse that login. MFA and portal session policies
remain your organization's responsibility. See
[privacy and disabling access](GETTING_STARTED.md#privacy-and-disabling-access)
for lifecycle limits, including already issued sessions.

## Project account CLI setup

Configure project profiles only after the project accounts exist and their
intended access is provisioned. Find actual account IDs in AWS Organizations or
the access portal; do not infer an account ID from its display name. Give each
project/environment a distinct profile name so switching one does not retarget
another. Diagnostics profiles never provide Git or deployment access.

### Project account administrator and assigned SSO profiles

For direct SSO, run the wizard for the account you need, for example:

```bash
aws configure sso --profile beta-admin
aws sts get-caller-identity --profile beta-admin --region <deploy-region> --no-cli-pager
```

Select the existing portal and Identity Center region, the intended **beta
account** and its actually assigned administrator permission set. Verify both
its account ID and expected SSO role. Use `OrganizationAdmin` only when it is
assigned to you. Configure a separate `prod-admin` for prod rather than changing
`beta-admin`; access to beta does not grant access to prod.

For a named sandbox, use its own profile (for example, `app-dev-alice`) and
**assigned permission set**, such as `SandboxDeveloper` where that assignment
exists. A sandbox developer profile is not automatically an administrator.
Use that account's intended deployment region and verify its caller account/role
before work. The diagnostics user need not have any of these admin/developer
assignments.

Alternatively, an authorized non-root management administrator can configure a
member role profile for a new beta account in local `~/.aws/config`:

```ini
[profile beta-admin]
source_profile = management
role_arn = arn:aws:iam::<beta-account-id>:role/OrganizationAccountAccessRole
region = <deploy-region>
output = json
```

Choose **one** setup for `beta-admin`, not both. Verify its `Account` is beta's
ID and `Arn` contains `assumed-role/OrganizationAccountAccessRole/` for this role
profile. This administrator-role path is different from a developer or
diagnostics profile. The new-member/invited-account and trust restrictions above
still apply. Renew its upstream `management` SSO login when it expires.

### Project diagnostics profiles (read-only)

Use the same [diagnostics prerequisites and SSO session](#foundation-diagnostics-profiles-read-only)
as the foundation profiles. Confirm **OrgForgeDiagnostics** is visible in the
portal for each enabled, active target account, including each named sandbox.
These profiles do not use administrator credentials or bridge roles.

Add only the profiles you need to local `~/.aws/config`, reusing the
`org-forge-debug` session configured above:

```ini
[profile app-beta-debug]
sso_session = org-forge-debug
sso_account_id = <app-beta-account-id>
sso_role_name = OrgForgeDiagnostics
region = <deploy-region>
output = json

[profile app-prod-debug]
sso_session = org-forge-debug
sso_account_id = <app-prod-account-id>
sso_role_name = OrgForgeDiagnostics
region = <deploy-region>
output = json

[profile app-dev-alice-debug]
sso_session = org-forge-debug
sso_account_id = <app-dev-alice-account-id>
sso_role_name = OrgForgeDiagnostics
region = <deploy-region>
output = json
```

If you used a different shared session name, substitute it in `sso_session`.
Alternatively, use `aws configure sso` with each project profile name, select
the same session and choose that account's **OrgForgeDiagnostics** role. Each
profile identifies **one account**; create a separate one for every project,
beta/prod account and named sandbox you need.

Verify each configured profile before using it, for example:

```bash
aws sts get-caller-identity --profile app-beta-debug --region <deploy-region> --no-cli-pager
aws sts get-caller-identity --profile app-prod-debug --region <deploy-region> --no-cli-pager
aws sts get-caller-identity --profile app-dev-alice-debug --region <deploy-region> --no-cli-pager
```

Every `Account` must match its target and every `Arn` must contain
`AWSReservedSSO_OrgForgeDiagnostics_`. Renew the shared login as described in
[foundation diagnostics](#verify-the-callers-and-an-allowed-read). Project
diagnostics covers permitted infrastructure metadata, **not** application
build/runtime log contents, repository contents, secrets or workload data.

### Source access profiles

For a project with a repository and delivery enabled, a beta/prod administrator
reaches source through this temporary-credential chain:

```text
beta/prod administrator → project AuthorBridge → source Author OR SourceDeploy
```

AuthorBridge roles are provided only for beta/prod accounts with delivery
enabled, not for sandbox accounts. `beta-admin` here means an already verified,
authorized beta administrator profile from the setup above, not a diagnostics
or sandbox developer profile.

Find the actual bridge ARN in the beta/prod account's project bridge stack:
open **Resources**, select the AuthorBridge IAM role and copy its ARN. Find
`OrgForgeSourceDeploymentRoleArn` in the project's source foundation stack
outputs. Use those ARNs and their actual shared `OfD<token>` prefix; do not guess
the token or use another project's roles. Then add these local profiles:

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

Each `source_profile` supplies temporary credentials to assume the next role;
these profiles select existing roles and do not grant permissions or require
manual IAM edits. Use distinct profile names per project. A prod administrator
uses the corresponding prod profile/bridge, not beta's. Installation-wide
OrgAdmins can alternatively use their existing authorized source admin session.

Verify each profile you configured before Git or deployment commands:

```bash
aws sts get-caller-identity --profile project-bridge --region "$HOME_REGION" --no-cli-pager
aws sts get-caller-identity --profile project-source-author --region "$HOME_REGION" --no-cli-pager
aws sts get-caller-identity --profile project-source-deploy --region "$HOME_REGION" --no-cli-pager
```

`project-bridge` must return the intended beta/prod account and its actual
`OfD<token>-AuthorBridge` role. The other profiles must return **source's**
account ID with that project's `OfD<token>-Author` or `OfD<token>-SourceDeploy`
role, respectively.

Use **Author for Git**, and **SourceDeploy for source bootstrap and initial
pipeline deployment**. The Author role cannot deploy or assume SourceDeploy.
SourceDeploy is intentionally administrative in the **shared source account**;
it is not an enforced per-project isolation boundary. Do not use it to bypass
repository review or protected-branch rules. Continue with
[project repository work](GIT_ACCESS.md#project-repositories) or the
[admin-run first install](GETTING_STARTED.md#admin-run-first-install).

Never put management credentials into project code or pipeline configuration.
Management may be the upstream login for your local member profile, but project
commands must select the intended project role. Machine pipelines use their own
deployment roles, not your human management session.

## Troubleshooting

- **No org-infra in the access portal during bootstrap:** assignments may not
  exist yet. Use the management administrator's console role-switching path
  linked above; do not wait for the first reconciliation to grant its own approval.
- **Cannot switch roles as root:** root cannot switch roles. Use the non-root
  management administrator prepared in Prerequisites.
- **`AccessDenied` when assuming a role:** renew the original login and check
  the caller account, target ID, role name and trust. Do not weaken trust or
  disable guardrails to get past a denial.
- **Expired chained credentials:** renew the upstream SSO session, not an
  unrelated profile. Do not save temporary keys as a workaround.
- **No pending approval on the named execution:** inspect that execution's status
  and history. It may still be building, already approved or failed/expired.
  An unanswered manual approval expires after seven days. Do not approve another
  execution without reviewing its revision.
- **Approved, but installation still running:** approval starts reconciliation.
  Wait for the entire execution to show **Succeeded**, including **Reconcile**,
  before the initial bootstrap rerun. Routine GitOps changes need no bootstrap rerun.
- **Diagnostics read denied:** verify the selected account/permission set, region,
  completed enablement and group membership. Organization/Identity Center APIs
  may require management or delegated-admin context. Only proven organization
  pipeline log contents are permitted. Do not retry with admin credentials or
  expand permissions automatically. See [diagnostics scope](GETTING_STARTED.md#read-only-diagnostics).

For failed stacks or interrupted installation, see [Recovery](RECOVERY.md).

AWS references: [console role switching](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_switch-role-console.html),
[Organizations member-account role](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_access-cross-account-role.html),
[CLI role profiles](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-role.html),
[manual approval](https://docs.aws.amazon.com/codepipeline/latest/userguide/approvals-approve-or-reject.html).
