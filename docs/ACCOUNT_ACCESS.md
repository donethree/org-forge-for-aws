# Account access

AWS calls a child account a **member account**. In F[ORG]E, org-infra, source,
optional DNS and project accounts are all member accounts. Management is the
organization's management account, not a place to run project code.

The setup instructions live in two places:

- [Prerequisites](PREREQUISITE.md#5-create-the-management-profile) — create
  the bootstrap administrator and local management profile.
- [Getting started](GETTING_STARTED.md) — account lookup, console role switching,
  member CLI profiles, pipeline approval and ongoing Identity Center access.

## Choose the access path for your task

| Task | Access path | Instructions |
| --- | --- | --- |
| Initial organization installation | Management administrator (`BootstrapAdministrator` with the default SSO setup) | [Prerequisites](PREREQUISITE.md#5-create-the-management-profile) |
| First pipeline approval, before member SSO assignments exist | Management administrator assumes org-infra's `OrganizationAccountAccessRole` | [Open org-infra](GETTING_STARTED.md#open-org-infra-before-identity-center-access-is-available) |
| Org-infra CLI administration | `org-infra-admin`, or an assigned direct SSO profile | [org-infra-admin setup](GETTING_STARTED.md#org-infra-admin) |
| Source CLI administration | `source-admin`, or an assigned direct SSO profile | [source-admin setup](GETTING_STARTED.md#source-admin) |
| Routine organization approval | Org-infra `ReleaseApprover` for `ReleaseApprovers`, or authorized `OrganizationAdmin` | [Approve the named execution](GETTING_STARTED.md#approve-the-named-execution) |
| Routine account access | Account and permission set assigned through Identity Center | [Enroll people](GETTING_STARTED.md#enroll-people-in-identity-center) |
| Read-only infrastructure diagnostics | Dedicated `OrgForgeDiagnostics` group and direct account-specific SSO profiles | [Diagnostics profiles](GETTING_STARTED.md#diagnostics-profiles-read-only) and [scope](GETTING_STARTED.md#read-only-diagnostics) |
| Project repository work | Beta/prod administrator → project AuthorBridge → source Author | [Source access profiles](GETTING_STARTED.md#source-access-profiles) |
| Initial project pipeline installation | Beta/prod administrator → project AuthorBridge → source SourceDeploy | [Admin-run first install](GETTING_STARTED.md#admin-run-first-install) |

`OrganizationAccountAccessRole` is the administrator role AWS Organizations
creates in **new** member accounts. It is not automatically created in invited
accounts. Both source permissions and the destination role's trust must allow
assumption; SCPs and explicit denies still apply.

CLI profiles select credentials; they do not grant permissions. A CLI login does
not switch your browser session. Keep separate names for different accounts and
check the returned caller account/role before an operation. Role-chained sessions
have a one-hour limit, and the upstream login must remain valid for refresh.

Author is repository-only and cannot deploy or assume SourceDeploy. SourceDeploy
is intentionally administrative in shared source, not a per-project isolation
boundary. Never run application code with management credentials or copy keys
into repositories or pipeline configuration.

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
