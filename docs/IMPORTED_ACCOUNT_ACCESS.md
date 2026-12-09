# Standalone imported AWS accounts

Import an invited account when you want Org Forge account access in a selected
OU without creating a project, repository, toolkit, or delivery pipeline. The
account and its existing workloads remain in place. Org Forge does not adopt
their stacks or IAM roles.

## Enroll an existing account

This guide assumes you completed [Org Forge bootstrap](GETTING_STARTED.md) with
the current code. No manual CloudFormation setup is required.

1. Review the effects of joining the organization with the account owner. Billing,
   root SCPs, and organization-wide service settings can apply as soon as the
   account accepts, even before Org Forge manages it.
2. From management, send an AWS Organizations invitation. Have the existing
   account's administrator accept it. Verify the account is `ACTIVE` and joined
   by invitation. For a new enrollment, the account must be at the root or
   already directly in the selected OU. Org Forge does not move it from another OU.
3. Add the 12-digit ID, a stable key, and an OU name to `config/organization.config.ts`. The
   shipped example includes `importedAccounts: []`; omission and `[]` both leave
   imports off.

   ```ts
   importedAccounts: [
     { key: 'legacy-payments', accountId: '123456789012', ouName: 'Legacy workloads' },
     { key: 'legacy-reporting', accountId: '234567890123', ouName: 'Legacy workloads' },
   ],
   ```

   `ouName` is required. New imports with the same exact name share a root-level OU:
   Org Forge uses the matching OU if it already exists, or creates one if it doesn't.
   It does not adopt or change an OU you created separately, and it won't reuse
   foundation, project, or older dedicated import OUs. Review the destination's
   service control policies (SCPs) before approval; they apply when the account moves in.

   Existing imports stay in their recorded OUs. When upgrading, add the OU name
   from each existing import's receipt to its declaration verbatim. Once enrolled,
   changing `ouName` fails reconciliation; it does not rename the OU or move the account.
   Keep the key and account ID unchanged. Do not edit generated IDs.
4. Review the revision and [approve its organization pipeline execution](GIT_ACCESS.md#5-access-review-and-approve-the-organization-pipeline).
   Wait for `Reconcile` and then `ImportAccounts` to succeed. That action creates
   or reuses the root child OU, verifies the exact single-account StackSet
   instance, and installs the platform baseline and configured access. If
   self-mutation changes the pipeline structure, verify the restarted execution
   uses the intended revision before approving it.

Bootstrap prepares StackSets setup without enabling trusted access. The first
approved execution with an eligible import automatically enables CloudFormation
StackSets trusted access if needed and creates the fixed StackSet. Trusted
access applies organization-wide, but `ImportAccounts` targets only each declared
account in its verified OU and the home Region. It does not deploy to other accounts in that OU.

## Set up imported account profiles

Use the **organization repository checkout** with the approved import declaration.
Set up only the access path you need. Neither command writes static credentials
or changes unrelated profiles.

| Setup command | Prerequisite | Profile added |
| --- | --- | --- |
| `pnpm profiles setup --import <key>` | Complete [administrator foundation setup](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup) as an approved management administrator. | `import-<key>-admin`, backed by `management` and `OrgForgeImportedAccountAccessRole`. |
| `pnpm profiles setup --import-debug <key>` | Complete [foundation diagnostics setup](ORG_ACCOUNT_ACCESS.md#foundation-diagnostics-profiles-read-only); the separate diagnostics user needs `OrgForgeDiagnostics` in management and the imported account. | `import-<key>-debug`, a direct SSO profile using the diagnostics session, with no administrator login. |

Each command checks the ready receipt in management, live account membership and
OU placement, and the actual intended caller. Use `--dry-run` to preview if the
required SSO session is already usable. A conflicting existing profile fails
even with `--yes`; the helper does not overwrite it.

## Use the profiles

| Profile | Concrete task |
| --- | --- |
| `import-<key>-admin` | Verify your account and imported role; perform separately approved administration in that account, subject to its SCPs. |
| `import-<key>-debug` | Verify the direct diagnostics caller and inspect permitted CloudFormation or infrastructure metadata. It does not grant arbitrary workload logs or administrative writes. |

For example, select the profile you actually set up and verify its caller before
using it:

```bash
aws --profile import-legacy-payments-debug --region "$HOME_REGION" sts get-caller-identity
aws --profile import-legacy-payments-debug --region "$HOME_REGION" cloudformation list-stacks
```

For admin, check that the returned role is `OrgForgeImportedAccountAccessRole`;
for diagnostics, check `AWSReservedSSO_OrgForgeDiagnostics_…`. The pipeline's
ordinary organization log permissions are unchanged; ask an authorized
organization operator for `ImportAccounts` build logs when investigating failures.

## Pause management or recover an interrupted import

Drain older approved or queued executions before removing a declaration. V1
removal stops new import reconciliation and profile setup, but **does not revoke
access or offboard the account**. It retains the account, OU, roles, assignments,
StackSet instance, and existing local profiles. Trusted access remains enabled.
Re-add the same key, ID, and OU name to resume. Use a separately reviewed offboarding
procedure if access must be revoked or policy placement changed.

Freeze organization topology changes during enrollment and through any retries.
If the account or OU was moved during an interruption, stop for review before retrying.
A retry can finish initial placement from the root before placement is recorded.
For an interrupted enrollment, inspect the per-account native receipt, recorded
StackSet operation and exact account/Region result, then retry the reviewed
revision. Do not broaden the StackSet target or substitute the standard member
role. A pre-existing reserved role, unowned assignment, foreign OU, or failed
rollback requires an operator to resolve ownership; never delete an existing
resource just to make the import run. Use one non-production invited account to
verify roles, both CLI paths, and a repeat run before approving production imports.

## Verify before importing production accounts

- Roll out with `importedAccounts: []` first. Verify existing accounts, access and
  pipeline behavior are unchanged, and fresh bootstrap did not enable trusted access.
- Approve a revision that declares one invited non-production account. Compare the
  actual OU, account, Region, StackSet operation and role with the declared target.
  Verify the baseline and intended assignments; confirm no project resources appeared.
- Run both profile setups with their intended users. Check the actual account and
  role, and confirm that diagnostics cannot perform administrative writes.
- Rerun the same revision. Verify that it reuses the same OU, instance, baseline,
  and assignments. Remove the declaration in a later approved run to verify that
  setup is refused but existing resources and access are retained.
