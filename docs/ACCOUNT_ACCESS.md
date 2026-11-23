# Account access

AWS calls a child account a **member account**. Foundation accounts (org-infra,
source and optional DNS) and project environments are members. Management owns
the organization; it is not a place to run project code.

Initial management preparation belongs in [Prerequisites](PREREQUISITE.md#5-create-the-management-profile).
[Getting started](GETTING_STARTED.md) covers installation, first approval and
Identity Center enrollment. [Git access](GIT_ACCESS.md) covers repository work and
approval separately from diagnostics.

## Choose the access path for your task

| Task | Profile/access |
| --- | --- |
| Initial installation | Non-root management administrator, normally `BootstrapAdministrator`. |
| Foundation administration | `org-infra-admin`, `source-admin`, optional `dns-admin`. |
| Organization Git | `org-infra-admin`, embedded in the org-infra repository's GRC remote URL. |
| Foundation inspection | `management-debug`, `org-infra-debug`, `source-debug`, optional `dns-debug`. |
| Project administration/inspection | `<key>-<env>-admin` / `<key>-<env>-debug`. |
| Project Git | `<key>-source-author`, or the corresponding environment/bridge path. |
| First project pipeline deployment | Authorized `<key>-source-deploy`, not Author or diagnostics. |
| Pipeline approval | Separately authorized administrator/approver console identity, not diagnostics. |

Profiles select credentials; they do not grant access or switch your browser's
console identity. `OrganizationAccountAccessRole` is created by Organizations in
**new** member accounts, not automatically in invited accounts. Source permissions,
destination trust, SCPs and explicit denies still apply.

## Foundation account CLI setup

After installation, from your organization's checkout:

```bash
pnpm profiles setup --org
```

This command configures **administrator profiles only**. It reuses the prerequisite
`management` profile and `management-sso` session, preserving the selected account
and permission set (`BootstrapAdministrator`, or an existing authorized
`OrganizationAdmin`). It does not rerun the configure wizard for an existing valid
profile or switch between those permission sets.

Before login it asks you to confirm the **management administrator** identity.
Open the printed device-code URL in that user's dedicated browser profile or a
fresh private window with no existing portal/IdP login. CLI login uses
`--use-device-code --no-browser`: setup does not open your default browser, run
global logout or clear your other sessions. Verify the displayed browser user
before approving. Existing browser/IdP authentication can still select a user
automatically; the script cannot erase those browser sessions.

If `management` is missing, setup guides you through the AWS CLI v2 wizard. Its
session-name prompt is prefilled with `management-sso`; press Enter to keep it.
Supply your actual portal URL, directory region and management account/administrator
role. No session name needs to be invented. Setup reads native CloudFormation
account identities rather than stale generated IDs and configures/validates:

| Profiles | Credentials |
| --- | --- |
| `management` | Existing direct administrator SSO selection, preserved. |
| `org-infra-admin`, `source-admin`, optional `dns-admin` | Verified `OrganizationAccountAccessRole` through management. |

Diagnostics login/assignments are **not** required for `--org`; configure them
separately with `--org-debug` below. Neither command creates AWS permissions,
users or memberships. Existing valid custom session names are shown and preserved,
not automatically renamed to the defaults.

No account IDs, role ARNs or profile names are command arguments. The script
shows each actual account/role/region, checks callers, previews the changes,
backs up your local config and installs the verified profiles. It does not
overwrite unrelated profiles or change either organization config file. Do not
overwrite unrelated sections manually to bypass a collision. A rerun
is safe and identical configuration is a no-op; interactive organization reruns
still request a fresh login for their selected access path. Setup never writes shared credentials or
static keys; AWS CLI manages its normal private SSO token cache. Do not commit
AWS config, backups, SSO caches or diagnostic snapshots.

```bash
pnpm profiles setup --org --dry-run
pnpm profiles setup --org --yes
```

`--dry-run` requires usable existing sessions and performs reads/verification,
but installs nothing and does not initiate interactive login. `--yes` accepts
normal reviewed config updates, **not** profile collisions or identity confirmation.
Alternate explicit `AWS_CONFIG_FILE` / `AWS_SHARED_CREDENTIALS_FILE` paths are
honored; unsafe symlinks, duplicate definitions and competing credential sources
fail without overwriting your config. Backups are private and retained. An initial
management seed configuration is separate from the later bulk profile update.

### Management administrator

The [management prerequisite](PREREQUISITE.md#5-create-the-management-profile)
normally selects `BootstrapAdministrator`. Setup preserves your actual SSO
permission-set choice rather than substituting a different administrator. Legacy
SSO layouts and non-SSO management sources are not converted automatically.

### org-infra-admin

Use this generated profile only for authorized org-infra administration and
[organization repository work](GIT_ACCESS.md#organization-repository). Its actual
caller is org-infra's `assumed-role/OrganizationAccountAccessRole/`, not management.
Before diagnostics enrollment, use the authorized administrator console path for
the first pipeline approval; diagnostics cannot approve its own installation.

After bootstrap is fully finished, use
`codecommit::<region>://org-infra-admin@organization` as the local Git remote.
Install `git-remote-codecommit` once; subsequent Git commands resolve this profile
automatically. See [one-time Git setup](GIT_ACCESS.md#one-time-local-git-setup).

### source-admin

This generated profile is administrative in source. Project Git and first
deployment use the narrower, explicitly selected [source access profiles](#source-access-profiles)
instead. It is not a read-only pipeline viewer.

### Direct SSO for routine foundation access

Users with assigned administrator/developer/approver permission sets can use
their own account-specific direct SSO profiles. This operator setup does not
enroll them or create privileges for a permission set they were not assigned.

### Foundation diagnostics profiles (read-only)

First [enable diagnostics](GETTING_STARTED.md#read-only-diagnostics), wait for
the **entire execution**, including **Reconcile**, to show **Succeeded**, and have
an Identity Center administrator enroll the intended diagnostics user. Confirm
`OrgForgeDiagnostics` is available in the portal for the intended accounts.

After administrator profile setup and diagnostics enrollment, run separately:

```bash
pnpm profiles setup --org-debug
```

This command configures `management-debug`, `org-infra-debug`, `source-debug` and
optional `dns-debug`. It authenticates/reads native inventory using diagnostics,
never authenticates your management administrator or assumes an administrator
role, and leaves the management profile/session unchanged.

Setup asks you to use that **separate diagnostics user**, then reuse the
`management-debug` SSO session across its profiles (or preserve an existing separate
diagnostics session name). This default session and the management-debug profile
have the same name but are distinct AWS config sections. The diagnostics portal
URL/directory region are reused from management; there is no second configure
wizard or session-name prompt. Administrator and diagnostics sessions remain distinct.

**Do not continue as the management user already signed into your normal browser.**
Open the printed verification URL in a dedicated diagnostics browser profile or
a fresh private window with no existing login, then sign in as the diagnostics
user already assigned `OrgForgeDiagnostics`. Setup uses device-code/no-browser
login and verifies the actual diagnostics role/account before saving profiles.
Separate session names alone cannot prove different underlying users: select the
correct user in the browser and confirm it when prompted. No user/membership
enumeration is used to infer identity.

The Identity Center region can differ from the workload region. Setup preserves
the directory's actual region and `sso:account:access` registration scope; service
calls use the actual home/deployment region. A profile name alone does not prove
read-only access: setup verifies the intended account and actual
`AWSReservedSSO_OrgForgeDiagnostics_` role before marking profiles usable.

After setup, inspect `OrgForgeOrganizationPipeline` without choosing a profile:

```bash
pnpm pipeline status --org
pnpm pipeline logs --org
```

These helpers automatically use `org-infra-debug`; native discovery uses
`management-debug`. They never fall back to administrator, default or environment
credentials. Expired SSO must be renewed as the intended diagnostics user, not
worked around with temporary keys. Account sessions remain one hour; valid shared
SSO sessions can refresh them. See [policy boundaries](DIAGNOSTICS_POLICY.md).

For a fresh diagnostics login and revalidation, rerun `pnpm profiles setup --org-debug`.
For a read-only preview without login or installation, add `--dry-run`; `--yes`
cannot skip user confirmation. A role-access denial means check the browser user
and assigned account/permission set; do not switch to administrator credentials.
Credential-resolution errors distinguish session, access, configuration and other SDK/provider failures
without dumping credential objects or raw SDK error bodies. Failed setup releases
its lock and does not install the bulk candidate profiles. A first management
wizard's separately saved seed can remain, as described above.

## Project account CLI setup

After the organization pipeline has successfully provisioned the new project
through **Reconcile**, run:

```bash
pnpm profiles setup --project <key>
```

Run `--org` first and, when diagnostics is enabled, complete `--org-debug` as well.
Project setup is unchanged: the command reuses its administrator and diagnostics
sessions; no new project-specific SSO wizard or profile-name argument is needed.
It reads the actual enabled, active, deployed project environments. A pending or
missing enabled account/role stops setup rather than inventing IDs. Existing
profiles for other projects stay unchanged and retired accounts are not added.

| Generated profile | Purpose |
| --- | --- |
| `<key>-<env>-admin` | Verified member administrator from management. |
| `<key>-<env>-debug` | Direct diagnostics SSO for that environment. |
| `<key>-<env>-bridge` | Actual AuthorBridge role in deployed beta/prod, when delivery is enabled. |
| `<key>-<env>-source-author` | Source Author through that environment's bridge. |
| `<key>-<env>-source-deploy` | SourceDeploy through that bridge; explicitly administrative. |
| `<key>-source-author` | Source Author through verified `source-admin`. |
| `<key>-source-deploy` | SourceDeploy through verified `source-admin`; explicitly administrative. |

An environment's default client region is its first configured deployment region,
or home region without an override. Profile creation is not proof of regional
deployment privileges. Repository/delivery-disabled projects omit delivery roles.
AuthorBridge roles are provided only for beta/prod, not for sandbox accounts.
A sandbox developer needs their own assigned permission set; diagnostics and
operator profiles do not grant developer membership.

### Project diagnostics profiles (read-only)

`<key>-<env>-debug` profiles share the foundation diagnostics login, selecting
their own real account. They have no `role_arn` or administrator/bridge chain.
They inspect authorized infrastructure metadata and registered pipeline build/log
output, not runtime application logs, repository contents, secrets or workload
data APIs. Disabled diagnostics is reported/skipped, never silently enabled.

### Source access profiles

Setup reads actual deployed source/bridge roles and verifies the
`OrgForgeSourceDeploymentRoleArn` output. It never guesses the `OfD` token or
chooses an arbitrary environment as a profile's upstream identity. Use Author for
Git. The Author role cannot deploy or assume SourceDeploy.

For project Git, put `<key>-source-author` (or the selected beta/prod
`<key>-<env>-source-author` profile) in
`codecommit::<region>://<profile>@<actual-repository-name>`. The repository is in
**source**; its name need not equal the project key. An assigned source
`CodeCommitDeveloper` direct SSO profile is also valid, subject to its protected
branch denies. Do not use SourceDeploy, `source-admin` or diagnostics as a shortcut
around a denied author push. See [project Git setup](GIT_ACCESS.md#project-repositories).

Renew the upstream `management` SSO login for the generated operator role chains;
a direct developer SSO profile renews its own login. GRC uses the existing named
profile chain without changing IAM/trust, account setup or CodeCommit resources.

SourceDeploy is intentionally administrative in the **shared source account**;
it is not an enforced per-project isolation boundary. It cannot substitute for
project approval or repository review. Never put management credentials into
project code or pipeline configuration. Continue with [project Git](GIT_ACCESS.md#project-repositories)
or the [admin-run first install](GETTING_STARTED.md#admin-run-first-install).

## Pipeline status and build/deployment logs

```bash
pnpm pipeline status --org
pnpm pipeline logs --org --execution <execution-id>
pnpm pipeline status --project <key> --pipeline <actual-name>
pnpm pipeline logs --project <key> --pipeline <actual-name> --execution <execution-id>
```

Organization helpers select `org-infra-debug`. Project helpers select `source-debug`
for source-hosted pipelines, or `<key>-<env>-debug` for a registered same-project
hosting environment. Profiles and regions are automatic; no administrator fallback.
Without `--execution`, the newest execution ID/revision is printed prominently.
For rollout/approval decisions, select the exact intended execution instead.

Register an **already installed** project pipeline once in that project's
`config/organization.config.ts` entry, with diagnostics enabled:

```ts
pipelineDiagnostics: {
  pipelines: [{
    name: 'actual-pipeline-name',
    stackName: 'ActualPipelineStack',
    // region: 'eu-west-1', // only when different from homeRegion
    // account: { environment: 'beta' }, // default is source
  }],
},
```

Review, check in and approve the organization pipeline change. It proves the
actual pipeline and its CodeBuild jobs belong to the registered stack/nested
lineage and installs exact account/region/log-group grants. No IDs or group ARNs
need copying. Register only dedicated build/deployment groups, not groups shared
with runtime workloads. Cross-account CloudFormation deployment actions remain
inspectable; remote CodeBuild actions/jobs outside that stack lineage are
unsupported. F[ORG]E does not create or adopt the project application pipeline.

Logs follow actual action/build IDs, including batch children/prior attempts, for
the selected execution. `--action <stage/action>` narrows output; `--limit <count>`
sets a total event limit (default 200, maximum 20000). Output states truncation,
pending/no-log-yet actions, unsupported providers and partial/denied reads.
CloudFormation/manual actions without CodeBuild streams have metadata, not
fabricated logs. Query success is not deployment success; incomplete supported
stream reads exit nonzero. No approval, retry, start, deploy or deletion is done.

Build scripts can print source data or secrets: exact group grants do not sanitize
their contents. Treat diagnostics membership as access to approved build output.
The helper neither retrieves runtime groups nor saves/uploads logs by default.
Changed/unregistered groups require a normal reviewed scope refresh; old logs can
become unreadable. Never expand access automatically after an `AccessDenied`.

## Troubleshooting

- **Missing/expired login:** run organization setup interactively and use the
  intended administrator/diagnostics users. Do not copy keys or weaken trust.
- **Wrong account/role or profile collision:** inspect the named local section;
  setup refuses to retarget it or overwrite unrelated configuration.
- **Pending project resources:** wait for the entire organization execution,
  including Reconcile, before project setup. A push or approval is not completion.
- **Diagnostics read denied:** check actual account/role, assignments, region,
  completed enablement and the project's reviewed log registration. Do not retry
  with administrator credentials. See [diagnostics scope](DIAGNOSTICS_POLICY.md).
- **Configuration lock:** inspect the owning setup process before removing a stale
  lock. Preserve backups and concurrent changes; do not blindly replace the file.
- **No pending approval:** inspect the intended revision/execution. Manual approval
  can expire; do not approve another execution to bypass an earlier failure.

For installation-state problems, see [Recovery](RECOVERY.md).
