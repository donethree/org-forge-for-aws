# RECOVERY

## Interrupted bootstrap

Re-run `pnpm org-forge:bootstrap -- --profile management`. Every step reads live AWS state first (stack status, repo history, pipeline definition, generated IDs) and resumes without duplicating accounts, repos, or pipelines.

Bootstrap needs a real Git checkout, configured commit author, Git and AWS CLI on PATH, and no unrelated staged files. It checks prerequisites before management mutation and checks staging again before committing only `config/organization.generated.ts`. Pipeline phase 2 never commits generated files. A feature-branch checkout seeds its current HEAD to remote `refs/heads/main`; a stale or missing local main is not used. Unexpected remote history or a changed HEAD/ref aborts without force-pushing. Resolve it explicitly before rerunning. Seeding uses temporary source-account session credentials and per-command AWS credential-helper settings, with ambient profile/role selectors disabled. No AWS seed push is part of local tests (tests use temporary local bare repositories).

Subprocesses are bounded: Git commands have two-minute limits, CDK bootstrap/deploy commands have one-hour limits, and other commands default to five minutes. Output is capped at 10 MiB per stream. A timeout or output overflow terminates the child (and its process group on POSIX); inspect actual CloudFormation state before retrying a terminated deployment, since it may still be running server-side. Errors redact supplied credential values, but avoid printing secrets in child output yourself.

## Failed management stacks (ROLLBACK_COMPLETE etc.)

The bootstrapper refuses to touch failed stacks blindly and prints a `recovery:` pointer. Inspect CloudFormation events in the console, delete or import the failed stack manually, then re-run. Never delete a stack holding `CfnAccount` resources casually — accounts are `RETAIN`ed and survive stack deletion.

## Deployment trust after an interrupted bootstrap

Initial creation uses management bootstrap trust. The explicit final handoff narrows admission to the native org-infra account and the exact `OrgForgeDeployBuildRole` ARN. Subsequent root updates preserve that trust even if delegation, source deployment, Git seeding or pipeline deployment later fails. Handoff reads the live template, not a stale `cdk.out`, and reports `narrowed` or `unchanged`.

Serialize manual commands with pipeline runs. A changed template fingerprint, unexpected role/trust document or non-terminal stack status requires inspection before retrying. Do not restore broad root trust or delete inventory stacks to bypass these guards; use authorized management recovery credentials to inspect stack events and the recorded installation.

## Missing Identity Center delegation

Delegation checks are filtered to `sso.amazonaws.com` and read every page; delegation for other AWS services is unrelated. Bootstrap may repair a missing SSO delegate after org-infra discovery and registers it before delegated deployments. Steady-state management or assignment cleanup requires the correct existing delegate and refuses foreign SSO delegation. Fresh identity-disabled installations perform no Identity Center/delegation reads; disabling previously managed identity still requires the cleanup preflight. Run bootstrap to repair a missing delegate rather than bypassing the steady-state check.

## Placeholder-root synth

If synth warns about a placeholder root ID, discovery has not run: run preflight, then bootstrap. Never deploy a placeholder-root template — OUs would target a nonexistent root.

## Wrong account / caller mismatch (wrong account guard)

Commands abort when the STS caller is not the recorded management account (the wrong account case).

Commands abort when the STS caller is not the recorded management account. Verify with `aws sts get-caller-identity --profile management` and check `organization.generated.ts` (`managementAccountId`). Regenerate from AWS rather than hand-editing IDs.

## Renames rejected

Project keys and account names/emails are immutable after first deploy. In Git-checkout builds the rename gate reads commit history and fails a rename attempt with a migration error — remove-then-add as separate reviewed commits instead. CODE_ZIP source artifacts carry no Git history, so those builds warn and skip the gate; it is not a durable last-applied-state guard. Until a durable state core exists, treat any account identity change as a manual migration you review and execute yourself.

## Closing an account (90-day window)

Retirement reads live CloudFormation account inventory, checks the management caller and organization, and requires a known, inactive project account in the organization's paginated membership list. Historical foundation accounts remain protected even if their DNS/images feature is disabled or removed. Decommissioning is operator work: the required `--decommissioned` flag acknowledges it, not proof that workloads are gone.

Removing config never closes anything. To retire: deactivate the environment, decommission workloads/DNS/assignments, then run `pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --profile management`. An accepted API request reports `closure-requested`, not immediate closure; PENDING_CLOSURE reports `already-requested`, CLOSED reports `already-closed`, and SUSPENDED/unknown states are refused for inspection. Closed accounts remain in the 90-day post-closure window (reopenable via AWS Support, residual bills possible) before permanent removal. Their original inventory identity remains reserved. Management and foundation accounts are protected and always refused.

## Orphaned central zone after DNS downgrade

Central zones are `RETAIN`ed: turning `dns.createHostedZone` back off orphans the zone instead of deleting it. Copy records to the project zone, flip the registrar nameservers, verify resolution, then delete the old zone by hand in the console.

## Interrupted AMI sharing or images disable

Sharing manages only recipient tuples recorded with `org-forge:sharing-owner` and `org-forge:share:<account-id>` EC2 tags. Existing unmarked grants (including public access) are not adopted or removed. Snapshot consumers are the union of all declared AMI consumers. Disabling images reconciles an empty desired set in the historical images account before phase 2 reports success; it does not delete that account.

Serialize executions for each installation. The tag journal detects some changed ownership but is not an atomic lock. Do not edit its tags or permissions while reconciliation runs. After an interruption, rerun phase 2: `pending-add` and `pending-remove` record unfinished work. Keep the markers until the corresponding permissions are repaired. Ensure there is tag capacity (50 user tags), and use unencrypted, self-owned images and snapshots in the configured home region.

Missing, deregistered, or inaccessible resources can prevent automatic completion. Inspect the exact AMI/snapshot and EC2 permissions with management-approved images-account credentials. Remove missing AMIs from desired config; independent snapshot discovery can then clean up surviving, marked snapshots. If a resource or its markers cannot be read, inspect and repair it explicitly rather than deleting tags to force a green run. Authorization, pagination, ownership, or encryption failures abort reconciliation; a retry alone does not guarantee recovery.
