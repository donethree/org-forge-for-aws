# RECOVERY

## Interrupted bootstrap

Inspect native CloudFormation state, then re-run `pnpm org-forge:bootstrap -- --profile management` when ownership and status are healthy. CloudFormation is the durable ownership authority, including inactive resources; generated IDs/Git HEAD are not. The per-target pending/owned/deleting journal recovers completed native work, but missing owned stacks, conflicting fingerprints, unreadable resources and failed/nonterminal stacks require inspection rather than blind retry. There is no separate application-state backend to reset. Normal pipeline artifact S3/KMS use is unrelated to ownership state.

Bootstrap needs a real Git checkout, configured commit author, Git and AWS CLI on PATH, and no unrelated staged files. It checks prerequisites before management mutation and checks staging again before committing only `config/organization.generated.ts`. Pipeline phase 2 never commits generated files. A feature-branch checkout seeds its current HEAD to remote `refs/heads/main`; a stale or missing local main is not used. Unexpected remote history or a changed HEAD/ref aborts without force-pushing. Resolve it explicitly before rerunning. Seeding uses temporary source-account session credentials and per-command AWS credential-helper settings, with ambient profile/role selectors disabled. No AWS seed push is part of local tests (tests use temporary local bare repositories).

Subprocesses are bounded: Git commands have two-minute limits, CDK bootstrap/deploy commands have one-hour limits, and other commands default to five minutes. Output is capped at 10 MiB per stream. A timeout or output overflow terminates the child (and its process group on POSIX); inspect actual CloudFormation state before retrying a terminated deployment, since it may still be running server-side. Errors redact supplied credential values, but avoid printing secrets in child output yourself.

## Failed management stacks (ROLLBACK_COMPLETE etc.)

The bootstrapper refuses failed stacks and prints a `recovery:` pointer. Inspect CloudFormation events, original templates, physical IDs and installation tags. Preserve evidence and use authorized management recovery/import procedures; do not delete inventory or retained-resource stacks to force recreation. Account RETAIN alone does not preserve ownership after deleting a stack. Lost root/child inventory is a recovery failure, never permission to create replacement accounts from checked-in source IDs.

## Deployment trust after an interrupted bootstrap

Initial creation uses management bootstrap trust. The explicit final handoff narrows admission to the native org-infra account and the exact `OrgForgeDeployBuildRole` ARN. Subsequent root updates preserve that trust even if delegation, source deployment, Git seeding or pipeline deployment later fails. Handoff reads the live template, not a stale `cdk.out`, and reports `narrowed` or `unchanged`.

Serialize manual commands with pipeline runs. A changed template fingerprint, unexpected role/trust document or non-terminal stack status requires inspection before retrying. Do not restore broad root trust or delete inventory stacks to bypass these guards; use authorized management recovery credentials to inspect stack events and the recorded installation.

## Missing Identity Center delegation

Delegation checks are filtered to `sso.amazonaws.com` and read every page; delegation for other AWS services is unrelated. Bootstrap may repair a missing SSO delegate after org-infra discovery and registers it before delegated deployments. Steady-state management or assignment cleanup requires the correct existing delegate and refuses foreign SSO delegation. Fresh identity-disabled installations perform no Identity Center/delegation reads; disabling previously managed identity still requires the cleanup preflight. Run bootstrap to repair a missing delegate rather than bypassing the steady-state check.

## Placeholder-root synth

If synth warns about a placeholder root ID, discovery has not run: run preflight, then bootstrap. Never deploy a placeholder-root template — OUs would target a nonexistent root.

## Wrong account / caller mismatch (wrong account guard)

Commands abort when the STS caller/organization disagrees with native installation identity (the wrong account case). Verify with `aws sts get-caller-identity --profile management` and inspect the native root. organization.generated.ts is only a disposable discovery hint; editing it cannot adopt foreign ownership.

## Renames rejected

Original account names/emails and project/environment identity bindings are immutable. CODE_ZIP source artifacts need no Git history: checks use live CloudFormation resources, outputs and the native manifest. Disable/remove preserves the original account/OU identity for reenable; changing a name or reusing a historical email under a new key is refused. Retained physical-name changes require explicit migration rather than orphan/recreate. Never bypass the guard by deleting a generated file, changing Git HEAD or removing the native registry.

## Disable/remove/reenable and interrupted assignment cleanup

Inactive accounts and retained repositories, keys, buckets, pipelines and zones keep native ownership. Removing config never authorizes account closure. Dormant automation loses role trust/grants, rules are disabled, and every non-source pipeline stage has an inbound transition fence. Relevant app executions must finish first; wait and retry rather than removing credentials under running work. Reenable uses original owned resources and IDs.

Identity disable deletes/waits only assignment-only stacks and preserves reusable groups/sets. An interrupted DELETE_IN_PROGRESS resumes its waiter; reenable finishes the recorded deletion before recreating assignments. No empty-resource template or inventory DeleteStack is used for cleanup. The V2 QUEUED pipeline serializes its own runs only: exclude concurrent bootstrap, phase-2, retirement, app transitions and manual permission/tag edits.

## Closing an account (90-day window)

Retirement reads live CloudFormation account inventory, checks the management caller and organization, and requires a known, inactive project account in the organization's paginated membership list. Historical foundation accounts remain protected even if their DNS/images feature is disabled or removed. Decommissioning is operator work: the required `--decommissioned` flag acknowledges it, not proof that workloads are gone.

Removing config never closes anything. To retire: deactivate the environment, decommission workloads/DNS/assignments, then run `pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --profile management`. An accepted API request reports `closure-requested`, not immediate closure; PENDING_CLOSURE reports `already-requested`, CLOSED reports `already-closed`, and SUSPENDED/unknown states are refused for inspection. Closed accounts remain in the 90-day post-closure window (reopenable via AWS Support, residual bills possible) before permanent removal. Their original inventory identity remains reserved. Management and foundation accounts are protected and always refused.

## Inactive central zones after DNS opt-out

Turning dns.createHostedZone off preserves the owned zone template/resources; it does not orphan them. ParentZoneNameservers outputs join the actual NameServers list; ParentZoneId outputs are API IDs, not nameservers. Plan record migration and registrar changes explicitly, verify DNS, and do not manually delete still-owned zones without a reviewed ownership migration.

## Interrupted AMI sharing or images disable

Sharing manages only recipient tuples recorded with `org-forge:sharing-owner` and `org-forge:share:<account-id>` EC2 tags. Existing unmarked grants (including public access) are not adopted or removed. Snapshot consumers are the union of all declared AMI consumers. Disabling images reconciles an empty desired set in the historical images account before phase 2 reports success; it does not delete that account.

Serialize executions for each installation. The tag journal detects some changed ownership but is not an atomic lock. Do not edit its tags or permissions while reconciliation runs. After an interruption, rerun phase 2: `pending-add` and `pending-remove` record unfinished work. Keep the markers until the corresponding permissions are repaired. Ensure there is tag capacity (50 user tags), and use unencrypted, self-owned images and snapshots in the configured home region.

Missing, deregistered, or inaccessible resources can prevent automatic completion. Inspect the exact AMI/snapshot and EC2 permissions with management-approved images-account credentials. Remove missing AMIs from desired config; independent snapshot discovery can then clean up surviving, marked snapshots. If a resource or its markers cannot be read, inspect and repair it explicitly rather than deleting tags to force a green run. Authorization, pagination, ownership, or encryption failures abort reconciliation; a retry alone does not guarantee recovery.

## Structural verification versus live acceptance

Local contract tests and read-only native/Get/Describe service checks are separate
evidence layers. A failed earlier phase never reports readiness success. The label
control-plane structure verified includes an explicit unverified list: real source
events, cross-account KMS artifacts, project deployment, runtime ECR use and AMI
launch/use need separately authorized disposable-organization acceptance. Runtime
pull declarations admit exact execution-role paths, but app CDK still owns caller
IAM policies and role creation. Do not infer effective live authorization from a
repository policy or a green local suite alone.
