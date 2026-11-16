# Access a child AWS account

AWS calls a child account a **member account**. Use these steps for org-infra,
source or a project account. The examples use **org-infra**, where you approve the
organization pipeline, and the `management` administrator profile from
[Create the management profile](../README.md#create-the-management-profile).

For the first approval, your management administrator assumes org-infra's
**`OrganizationAccountAccessRole`**. AWS Organizations creates this
full-administrator role in newly created member accounts. You do not need a
member-account password, root access keys or an Identity Center assignment in
org-infra. Those assignments may not exist until you approve the pipeline.

## 1. Find the child account ID

Bootstrap prints the org-infra account ID. Alternatively, in the management
account's **CloudFormation** console, select your home region, open
`OrgForgeBootstrapStack` → **Outputs**, and copy `OrgInfraAccountId`.
For source, copy `SourceAccountId`. Other member account IDs are listed under
**AWS Organizations → AWS accounts** in the management account.

For a CLI lookup, use your configured `management` profile. Renew its SSO session
with `aws sso login --profile management` if needed. Run these commands in the
same terminal, replacing `us-west-2` with your configured home region:

```bash
HOME_REGION='us-west-2'
aws sts get-caller-identity --profile management --no-cli-pager
ORG_INFRA_ACCOUNT_ID="$(aws cloudformation describe-stacks \
  --stack-name OrgForgeBootstrapStack \
  --profile management --region "$HOME_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='OrgInfraAccountId'].OutputValue | [0]" \
  --output text --no-cli-pager)"
printf 'org-infra account ID: %s\n' "$ORG_INFRA_ACCOUNT_ID"
```

The caller's `Account` must be management, and `ORG_INFRA_ACCOUNT_ID` must be the
intended **12-digit member account ID**. Stop if the lookup fails or returns
`None`/empty: check the account, region and stack before continuing.

## 2. Console: switch into the child account

1. Sign in to the **management account's console** as a non-root administrator.
   With the README's Identity Center setup, open your **AWS access portal**,
   select **management**, then **`BootstrapAdministrator`**. If you use an
   existing IAM/federated administrator instead, use its normal console sign-in.
   CLI `aws sso login` alone does not open an account console session.
2. In the console's top-right account menu, choose **Switch role**. With
   multi-session support enabled, choose **Add session → Switch role**.
3. Enter:

   | Field | Value |
   | --- | --- |
   | Account | org-infra's 12-digit account ID from step 1 |
   | Role | `OrganizationAccountAccessRole` |
   | Display name (optional) | `org-infra` |

4. Choose **Switch Role**. Confirm the top-right account/role is org-infra's
   `OrganizationAccountAccessRole`, then select your **home region**.
5. When finished, use the account menu's **Switch back** option to return to
   management. For another child account, start from management again and use
   that child's account ID with the same role name.

**Do not use a root console session:** root cannot switch roles. Use the
non-root management administrator from the README. No new member IAM user or
root-password setup is required.

## 3. CLI: assume the child role with a named profile

After the lookup in step 1, create a local profile that assumes the child role
through `management`. These commands update only your local `~/.aws/config`.
If `org-infra-admin` already exists, inspect it first; reuse it only if it points
to the intended account/role, or choose a different profile name rather than
overwriting an unrelated profile.

```bash
aws configure set role_arn "arn:aws:iam::${ORG_INFRA_ACCOUNT_ID}:role/OrganizationAccountAccessRole" --profile org-infra-admin
aws configure set source_profile management --profile org-infra-admin
aws configure set region "$HOME_REGION" --profile org-infra-admin
aws configure set output json --profile org-infra-admin
aws sts get-caller-identity --profile org-infra-admin --no-cli-pager
```

Confirm `Account` is org-infra's ID and `Arn` contains
`assumed-role/OrganizationAccountAccessRole/`. Include
`--profile org-infra-admin` on subsequent org-infra CLI commands. This does not
switch your browser's account; use step 2 for console access.

The CLI calls `sts:AssumeRole` automatically and obtains temporary credentials.
Do not copy access keys into the repository or configure long-lived keys for
this role. Renew an expired management SSO session with
`aws sso login --profile management`, then retry the member-profile command.
Role chaining limits each assumed-role session to one hour.

For source or a project account, create a **different profile** (for example,
`source-admin` or `beta-admin`) using that account's ID in `role_arn`, with
`source_profile = management` and your intended region. Verify its caller ID
before use. For project Git/delivery work, use the separate
[Author/SourceDeploy profiles](../README.md#source-access-profiles); do not run
application code with management credentials.

## 4. Approve the bootstrap pipeline

`awaiting-approval` / exit **3** means bootstrap is paused for a human decision,
not that installation has finished. Approval allows foundation reconciliation
to run and change AWS resources. Review the intended configuration first.

1. Copy the **pipeline name and execution ID** from bootstrap's `pending` message.
   The organization pipeline is `OrgForgeOrganizationPipeline` in **org-infra**,
   not the management or source account.
   For later GitOps changes, select the execution for the commit you pushed to
   the organization repository instead.
2. **Initial bootstrap:** use [console role switching](#2-console-switch-into-the-child-account)
   to open org-infra as `OrganizationAccountAccessRole`; do not wait for org-infra
   to appear in your Identity Center portal. **Routine approvals:** use your
   [assigned Identity Center access](#5-ongoing-access-through-identity-center),
   such as org-infra's `OrganizationAdmin` or `ReleaseApprover`. If Identity Center
   is disabled, use an authorized non-root administrator/approver session.
3. In org-infra's **home region**, open **CodePipeline → Pipelines →
   OrgForgeOrganizationPipeline**. Open the **Execution** tab and select the **exact
   execution ID** selected above. Check its source commit and configuration
   changes; do not approve a different or merely the newest execution.
   In the unchanged bootstrap checkout, `git rev-parse HEAD` shows the seeded
   commit, including any generated-file commit bootstrap made.
4. Open the pending **`ApproveFoundation`** manual approval action in the
   **Foundation** stage, then choose **Review**. Confirm the execution/source
   revision in the review details (**Revisions** tab), add a review comment,
   choose **Approve**, then **Submit**. Do not choose **Release change** or start
   another execution to get past the pause.
5. **Wait for the entire named execution to show Succeeded**, including its
   post-approval **Reconcile** action. Accepting the approval only allows
   reconciliation to start; it does not mean the foundation resources are ready.
   Keep checking that execution's status in the console. Do not rerun bootstrap
   while it is **In progress**. If it fails, inspect the failed action and follow
   [Recovery](RECOVERY.md) rather than rerunning immediately.
6. **Initial bootstrap only, after Succeeded:** from your original bootstrap
   checkout, with **unchanged source**, rerun:

   ```bash
   pnpm org-forge:bootstrap -- --profile management
   ```

Bootstrap observes the seeded revision's execution; it does not start a
duplicate. `control-plane-installed` / exit **0** means that initial run
succeeded. A new commit is a new revision and may need a separate approval.
For routine GitOps approvals, monitor the approved execution to completion;
do not rerun initial bootstrap.
For failed, stopped or expired executions, inspect the execution and follow
[Recovery](RECOVERY.md) rather than approving unrelated work or blindly retrying.

Optional read-only CLI inspection, after creating `org-infra-admin` in step 3:

```bash
PIPELINE_EXECUTION_ID='REPLACE_WITH_EXECUTION_ID_FROM_BOOTSTRAP'
aws codepipeline get-pipeline-execution \
  --pipeline-name OrgForgeOrganizationPipeline \
  --pipeline-execution-id "$PIPELINE_EXECUTION_ID" \
  --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
```

This displays the execution's status and source artifact revisions; it **does
not approve** it. Use the console review steps above to submit your decision.

## 5. Ongoing access through Identity Center

After the pipeline creates groups/permission sets/assignments, enroll your user
in the appropriate group. Then select the child account and assigned permission
set in the AWS access portal: `OrganizationAdmin` for an authorized `OrgAdmins`
administrator, or org-infra's `ReleaseApprover` for a `ReleaseApprovers` member.
Use the permissions needed for the task instead of the bootstrap administrator
path for routine approvals. If Identity Center is disabled, continue using an
authorized non-root administrator/approver path.

To configure direct CLI SSO access after assignment:

```bash
aws configure sso --profile org-infra-sso
aws sso login --profile org-infra-sso
aws sts get-caller-identity --profile org-infra-sso --no-cli-pager
```

Use your existing portal URL and Identity Center region; choose **org-infra**
and your assigned permission set, with your home region as the default client
region. This is a separate profile from the management-backed role profile.

## Troubleshooting

- **No org-infra in the portal during bootstrap:** expected before assignments
  exist. Open the **management** administrator console session and switch roles.
- **`AccessDenied` when assuming the role:** renew your management login and check
  the caller account and target ID. The source needs `sts:AssumeRole`, and the
  member role must trust management; SCPs/explicit denies still apply. Do not
  weaken trust or disable guardrails to get past a denial. This role is created
  for new Organizations accounts, not automatically for invited accounts.
- **No pending approval on the named execution:** inspect its status/history.
  It may still be building, already approved or failed/expired. An unanswered
  manual approval expires after seven days; do not approve another execution
  without reviewing its revision.

AWS references: [console role switching](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_switch-role-console.html),
[Organizations member-account role](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_accounts_access-cross-account-role.html),
[CLI role profiles](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-role.html),
[manual approval](https://docs.aws.amazon.com/codepipeline/latest/userguide/approvals-approve-or-reject.html).
