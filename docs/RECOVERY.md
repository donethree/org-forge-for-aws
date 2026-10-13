# RECOVERY

## Interrupted bootstrap

Re-run `pnpm org-forge:bootstrap -- --profile management`. Every step reads live AWS state first (stack status, repo history, pipeline definition, generated IDs) and resumes without duplicating accounts, repos, or pipelines.

## Failed management stacks (ROLLBACK_COMPLETE etc.)

The bootstrapper refuses to touch failed stacks blindly and prints a `recovery:` pointer. Inspect CloudFormation events in the console, delete or import the failed stack manually, then re-run. Never delete a stack holding `CfnAccount` resources casually — accounts are `RETAIN`ed and survive stack deletion.

## Placeholder-root synth

If synth warns about a placeholder root ID, discovery has not run: run preflight, then bootstrap. Never deploy a placeholder-root template — OUs would target a nonexistent root.

## Wrong account / caller mismatch (wrong account guard)

Commands abort when the STS caller is not the recorded management account (the wrong account case).

Commands abort when the STS caller is not the recorded management account. Verify with `aws sts get-caller-identity --profile management` and check `organization.generated.ts` (`managementAccountId`). Regenerate from AWS rather than hand-editing IDs.

## Renames rejected

Project keys and account names/emails are immutable after first deploy. A rename attempt fails at the stable gate with a migration error — remove-then-add as separate reviewed commits instead.

## Closing an account (90-day window)

Removing config never closes anything. To retire: decommission workloads/DNS/assignments first, then `pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --profile management`, then remove the config. Closed accounts show CLOSED for up to 90 days (reopenable via AWS Support, residual bills possible), then are permanently removed. Management and foundation accounts are protected and always refused.

## Orphaned central zone after DNS downgrade

Central zones are `RETAIN`ed: turning `dns.createHostedZone` back off orphans the zone instead of deleting it. Copy records to the project zone, flip the registrar nameservers, verify resolution, then delete the old zone by hand in the console.
