# Organization account access

Set up profiles first, then use the [profile/task table](#choose-the-access-path-for-your-task)
to choose one. This guide covers management, org-infra, source and optional DNS.
For project environments and project repository/deployment roles, use
[Project account access](PROJECT_ACCOUNT_ACCESS.md). For standalone invited
accounts, see [Imported account access](IMPORTED_ACCOUNT_ACCESS.md).

Initial management preparation belongs in [Prerequisites](PREREQUISITE.md#5-create-the-management-profile).
[Getting started](GETTING_STARTED.md) covers installation and Identity Center
enrollment. [Git access](GIT_ACCESS.md#organization-repository) covers repository
work and pipeline approval.

## Foundation account CLI setup

After installation, from your organization's checkout:

```bash
pnpm profiles setup --org
```

This configures **administrator profiles only**. It reuses the prerequisite
`management` profile and its SSO session, preserving the selected permission set
(`BootstrapAdministrator`, or an existing authorized `OrganizationAdmin`).
Existing valid custom session names are preserved, not renamed.

If `management` is missing, the AWS CLI v2 wizard runs. Keep the prefilled
`management-sso` session name and supply your actual portal URL and Identity
Center directory region. When several accounts are listed, match the numeric
account ID to the management account from your prerequisites, not the first item.

| Wizard prompt | What to select |
| --- | --- |
| AWS account | Your organization's **management account**, not org-infra, source, DNS or a project account. |
| IAM role / permission set | **`BootstrapAdministrator`** for initial setup. Preserve an existing deliberately authorized `OrganizationAdmin` selection instead if that is your established profile. Never choose `OrgForgeDiagnostics` here. |

If the account or permission set is missing, cancel and check your user and
assignment. Do not substitute another account or permission set. An existing
valid profile does not rerun this wizard or switch permission sets; legacy SSO
and non-SSO sources are not automatically converted.

You do not repeat the wizard for each member account. Setup discovers actual
account IDs from native CloudFormation inventory, then configures `org-infra-admin`,
`source-admin` and optional `dns-admin` through management. Their verified caller
is the member account's `assumed-role/OrganizationAccountAccessRole/`, not management.
Diagnostics login/assignments are **not** required.

### Sign in as the intended user

Before login, confirm the **management administrator** identity. Open the printed
device-code URL in that user's dedicated browser profile or a fresh private
window with no portal/IdP login. Check the displayed user before approving.
Setup uses `--use-device-code --no-browser`: no default browser opens, no global
logout runs, and other sessions are not cleared. Existing browser/IdP login can
still select a user automatically; separate session names do not prove separate users.

### Preview, save and rerun

```bash
pnpm profiles setup --org --dry-run
pnpm profiles setup --org --yes
```

Setup displays the actual account/role/region, verifies callers, previews changes
and backs up your local config before saving. No account IDs, role ARNs or profile
names are command arguments. It does not create permissions, users or memberships,
change either organization config file, or write shared credentials/static keys.
Do not overwrite unrelated sections manually to bypass a collision.

`--dry-run` requires usable sessions, performs reads/verification and installs
nothing; it never initiates login. `--yes` accepts normal config changes, **not**
identity confirmation or collisions. Interactive reruns request a fresh login
for only the selected access path; matching configuration is a no-op.

Explicit `AWS_CONFIG_FILE` / `AWS_SHARED_CREDENTIALS_FILE` paths are honored.
Unsafe symlinks, duplicate definitions and competing credential sources fail
without overwriting config. Backups are private and retained. The first wizard's
saved management seed is separate from the later bulk profile update and may
remain if that update fails. Do not commit config, backups, SSO caches or snapshots.

### Direct SSO for routine foundation access

Users with assigned administrator/developer/approver permission sets can use their
own account-specific direct SSO profiles. Operator setup does not enroll them or
grant an unassigned permission set. CLI profiles do not switch your browser's
console identity. For the first pipeline approval before diagnostics enrollment,
use the authorized administrator console path; diagnostics cannot approve its
own installation. See [organization approval](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline).

### Foundation diagnostics profiles (read-only)

First [enable diagnostics](GETTING_STARTED.md#read-only-diagnostics), wait for the
**entire execution**, including **Reconcile**, to show **Succeeded**, and have an
Identity Center administrator enroll the intended separate diagnostics user.
That user needs `OrgForgeDiagnostics` in management and the intended member accounts.

After administrator profile setup and diagnostics enrollment, run separately:

```bash
pnpm profiles setup --org-debug
```

**The upstream account is management, and the permission set is
`OrgForgeDiagnostics`.** Unlike the initial administrator setup, this command
does **not** run an account-selection wizard: it takes the management account ID
from `management` and creates `management-debug` with that account and permission set.
The portal URL/directory region are reused, not the administrator's credentials.

| Setup detail | Account or selection |
| --- | --- |
| Upstream `management-debug` profile | The **management account** that owns your organization, with **`OrgForgeDiagnostics`**. |
| Browser sign-in | The **separate diagnostics user**, not the management administrator. If the portal asks you to choose account/access, use management → `OrgForgeDiagnostics`, not an administrator permission set. |
| Other foundation profiles | Setup discovers org-infra, source and optional DNS and selects `OrgForgeDiagnostics` in each automatically; no repeated account wizard. |

Setup asks you to use the separate diagnostics user, then reuse the
`management-debug` SSO session across these profiles, or preserve an existing
separate diagnostics session name. The session and profile share a default name
but are distinct config sections. There is no second session-name prompt.

**Do not continue as the management user in your normal browser.** Open the
printed verification URL in a dedicated diagnostics browser profile or a fresh
private window without an existing login. Confirm the displayed diagnostics user
before approving. User/group enumeration is not used to infer identity.

The command creates `management-debug`, `org-infra-debug`, `source-debug` and
optional `dns-debug`. It authenticates and reads native inventory using diagnostics,
never authenticates management administrator credentials or assumes an administrator
role, and leaves the management profile/session unchanged. Missing account access
is an error, not a reason to select another account or switch to administrator.

The Identity Center region can differ from the workload region. Setup preserves
the actual directory region and `sso:account:access` registration scope; service
calls use the home/deployment region. A profile name alone does not prove read-only
access: setup checks each account and its actual `AWSReservedSSO_OrgForgeDiagnostics_`
role before saving.

For fresh diagnostics login/revalidation, rerun `pnpm profiles setup --org-debug`.
`--dry-run` never logs in or installs changes; `--yes` cannot bypass identity
confirmation. Account sessions remain one hour; valid shared SSO sessions can
refresh them. Credential errors distinguish session, access, configuration and
other provider failures without dumping credentials or raw SDK error bodies.
Failed bulk setup releases its lock and leaves the prior config installed.

### Operator diagnostics for an environment-hosted pipeline

Use this only for an explicitly registered pipeline hosted in a project
environment. After a successful Reconcile and `--org-debug` setup, confirm the
diagnostics user has `OrgForgeDiagnostics` in the registered hosting account.
Add a new section to your local AWS config for that account (do not replace an
unrelated profile):

```ini
[profile <key>-<env>-debug]
sso_session = <the session named in management-debug>
sso_account_id = <verified hosting account ID>
sso_role_name = OrgForgeDiagnostics
region = <registered pipeline Region>
```

Use the project's **key**, not its access alias. Run
`pnpm pipeline status --project <key> --pipeline <actual-name>` to verify it.
The helper checks the account and role before reading the pipeline. If the
assigned role is missing, stop and have an administrator check the diagnostics
assignment. Do not substitute an admin profile or an `of-…-debug` profile.

## Choose the access path for your task

### Organization profiles

| Profile | What you can do with it |
| --- | --- |
| `management` | Run the initial organization preflight/bootstrap and discover member accounts for administrator profile setup. Use the organization pipeline for later configuration changes, not manual foundation deployments. |
| `org-infra-admin` | Pull and push changes in the `organization` repository, or look up its pipeline execution before diagnostics is available. Use this profile in the repository's GRC remote URL after bootstrap finishes. |
| `source-admin` | Check source-account stacks and troubleshoot platform IAM roles when full account access is authorized. Use the assigned `of-<alias>-git` profile for project Git, not this broad profile. |
| `dns-admin` | Update parent-zone DNS records in the optional DNS account when authorized. |
| `management-debug` | Check which organization accounts exist and read management stack status/templates and permitted Identity Center assignment metadata. |
| `org-infra-debug` | Check whether `OrgForgeOrganizationPipeline` succeeded and read its Synth, self-mutation and Reconcile build/deployment logs. |
| `source-debug` | Read source stack status/templates and inspect build/deployment output for explicitly registered source-hosted project pipelines. It cannot clone repositories or push code. |
| `dns-debug` | Read the optional DNS account's CloudFormation stack/template and parent-zone nameserver outputs without changing DNS records. |

Profiles select credentials; they do not grant access. `OrganizationAccountAccessRole`
exists by default in **new** Organizations member accounts, not automatically in
invited accounts. Source permissions, destination trust, SCPs and explicit denies
still apply. Pipeline approval uses a separately authorized console identity,
not a diagnostics profile; see [approval steps](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline).

## Pipeline status and build/deployment logs

After diagnostics setup:

```bash
pnpm pipeline status --org
pnpm pipeline logs --org --execution <execution-id>
```

Helpers automatically use `org-infra-debug`, with `management-debug` for native
discovery. They never fall back to administrator, default or environment credentials.
Without `--execution`, the newest execution ID/revision is printed prominently.
For rollout/approval decisions, select the exact intended execution.

Logs follow verified CodeBuild action/build IDs for that execution, including
batch children/prior attempts. `--action <stage/action>` narrows output;
`--limit <count>` sets the total event limit (default 200, maximum 20000).
Output reports truncation, pending/no-log actions, unsupported providers and
partial/denied reads. Manual/CloudFormation actions without CodeBuild streams
have metadata, not fabricated logs. Incomplete supported stream reads exit nonzero.
Query success is not deployment success; helpers never approve, retry, start,
deploy or delete anything.

Only verified build/deployment log groups are readable, not application runtime
logs, repository contents, secrets or workload data. Build output itself can
contain sensitive data: grants do not sanitize it. Helpers do not save/upload
logs by default. See [diagnostics policy boundaries](DIAGNOSTICS_POLICY.md) and
[project pipeline registration](PROJECT_ACCOUNT_ACCESS.md#pipeline-status-and-builddeployment-logs).

## Troubleshooting

- **Missing/expired login:** rerun `--org` for the management administrator or
  `--org-debug` for diagnostics, using the correct browser user. Do not copy keys
  or weaken trust.
- **Wrong account/role or collision:** check the named local profile. Setup refuses
  to retarget it or overwrite unrelated configuration.
- **Diagnostics read denied:** check the user, account assignment, region and
  completed enablement. Do not retry with administrator credentials.
- **Configuration lock:** inspect the owning setup process before removing a stale
  lock. Preserve backups and concurrent changes; do not blindly replace the file.
- **No pending approval:** check the intended revision/execution; an approval may
  have expired. Do not approve another execution to bypass a failure.

For installation-state problems, see [Recovery](RECOVERY.md). For project accounts,
continue with [Project account access](PROJECT_ACCOUNT_ACCESS.md).
