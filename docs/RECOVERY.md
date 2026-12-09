# RECOVERY

## Interrupted bootstrap

Routine operator Git uses [git-remote-codecommit](GIT_ACCESS.md#one-time-local-git-setup).
The internal bootstrap seeding/authentication described here is unchanged and
still expects its exact HTTPS remote. Convert that remote to GRC only after
bootstrap, including its finish pass, has completed. A later necessary bootstrap
retry needs the original verified HTTPS seed destination, not a change to AWS
accounts, repository resources or IAM grants.

Inspect native CloudFormation state, then re-run `pnpm org-forge:bootstrap -- --profile management` when ownership and status are healthy. CloudFormation is the durable ownership authority, including inactive resources; generated IDs/Git HEAD are not. The per-target pending/owned/deleting journal recovers completed native work, but missing owned stacks, conflicting fingerprints, unreadable resources and failed/nonterminal stacks require inspection rather than blind retry. There is no separate application-state backend to reset. Normal pipeline artifact S3/KMS use is unrelated to ownership state.

Bootstrap needs a real Git checkout, configured commit author, Git and AWS CLI on PATH, and no unrelated staged files. It checks prerequisites before management mutation and checks staging again before committing only `config/organization.generated.ts`. Pipeline phase 2 never commits generated files. A feature-branch checkout seeds its current HEAD to remote `refs/heads/main`; a stale or missing local main is not used. Unexpected remote history or a changed HEAD/ref aborts without force-pushing. Resolve it explicitly before rerunning. Seeding uses a refreshing member-account credential-process chain and per-command AWS Git helpers, with unrelated ambient profile/role selectors disabled.

Subprocesses are bounded: Git commands have two-minute limits and other commands
default to five minutes unless their caller sets a specific deployment limit.
Output is capped at 10 MiB per stream. Timeout/overflow terminates the child/process
group on POSIX; native service work may still be running, so inspect it before
retrying. Avoid printing secrets, even though command errors redact supplied values.

SDK clients retain refreshing profile/container and assumed-role providers through
waits/retries. Role chaining still has a one-hour session limit; refresh renews
sessions rather than extending that limit. Exhausted upstream authentication names
the original profile or container session. Renew that source, not an unrelated
management profile. Git credential-process files contain only nonsecret chain/path
references and are removed on success/failure. Toolkits are deployed natively from
a pinned, attributed template derivative; wrong owner/qualifier/version/store
identities fail for explicit recovery, not automatic adoption or CLI rebootstrap.

Profiles using `credential_source = Environment`, including nested source-profile
chains, keep their original upstream environment inputs through a child-only
bridge. The credential helper restores them only inside its process; the outer
AWS CLI still selects the refreshing member profile. No resolved source/member
credentials are written into temporary configuration. If the original upstream
session expires, renew that source and retry; this does not extend its lifetime.

## Failed management stacks (ROLLBACK_COMPLETE etc.)

The bootstrapper refuses failed stacks and prints a `recovery:` pointer. Inspect CloudFormation events, original templates, physical IDs and installation tags. Preserve evidence and use authorized management recovery/import procedures; do not delete inventory or retained-resource stacks to force recreation. Account RETAIN alone does not preserve ownership after deleting a stack. Lost root/child inventory is a recovery failure, never permission to create replacement accounts from checked-in source IDs.

Accounts and their parent OUs use Retain deletion/replacement policies. The native
bootstrap also enables and verifies the root's actual termination-protection API
flag after creation and on update/no-change reruns, before proceeding or handing
off trust. This is not atomic protection at creation time. A denied, unknown or
ineffective protection update aborts bootstrap; inspect/repair it with authorized
management credentials, rather than bypassing the check. No pipeline root
DeleteStack permission is added.

## Deployment trust after an interrupted bootstrap

Organization source and its self-updating pipeline are both in org-infra. The
native foundation executor creates the pipeline only during explicit bootstrap;
after installation, CDK self-mutation is its sole update owner. Rerunning bootstrap
does not roll a healthy self-mutated pipeline back to a generated blueprint.
Steady reconciliation checks installed source/pipeline ownership and status before
topology writes. Missing owned stacks, unfinished bootstrap intent or foreign
coordinates need recovery, not a compatibility creation fallback.

Initial creation uses management bootstrap trust. The explicit final handoff narrows admission to the native org-infra account and the exact `OrgForgeDeployBuildRole` ARN. Subsequent root updates preserve that trust even if delegation, source deployment, Git seeding or pipeline deployment later fails. Handoff reads the live template, not a stale `cdk.out`, and reports `narrowed` or `unchanged`.

Serialize manual commands with pipeline runs. A changed template fingerprint, unexpected role/trust document or non-terminal stack status requires inspection before retrying. Do not restore broad root trust or delete inventory stacks to bypass these guards; use authorized management recovery credentials to inspect stack events and the recorded installation.

## Root SCP policy type not enabled

ALL features makes policy types available, but does not prove that SCPs are
enabled on the root. Preflight reads paginated native root PolicyTypes and
requires exactly one SERVICE_CONTROL_POLICY entry in ENABLED status before
stack changes. A missing, pending, unknown or contradictory status is an
actionable failure naming the root/type. Using separately authorized management
access, inspect/enable that policy type, wait until the root reports ENABLED,
then rerun preflight/bootstrap. Preflight never calls EnablePolicyType or
implicitly changes the organization's policies.

## Optional SCP drift or interrupted Reconcile

Pause queued executions and other topology or policy writers. Using authorized
management access, inspect the native stack events, the root inventory's pending
intent, and the current Organizations policy bodies and attachments. `Reconcile`
can resume from an unchanged pre-state, including a verified prepared CREATE
change set, or promote an exact completed result;
it stops on unknown, partial, rolled-back, or out-of-band state it cannot verify.

If a denial locks out a member workflow, use the separately authorized management
recovery path. Identify the specific optional policy ID and exact target first.
Do not disable the SCP type, detach the baseline or `FullAWSAccess`, delete a
managed stack, or assume a same-name policy or OU proves ownership. A manual
emergency detach leaves native drift; Reconcile will not silently restore the
deny. Correct and verify native template and live attachment state before
resuming runs. See the [SCP catalog](SCP_CATALOG.md).

## Missing Identity Center delegation

Initial preflight uses `org-forge:preflight -- --profile management --bootstrap`;
plain preflight requires the installed native root and steady delegation. Both
are read-only. An absent organization needs separate bootstrap consent through
`--create-organization`, never an automatic preflight mutation. A denied/unknown
read, billing-only organization or member-account caller is not an absence case.

Delegation checks are filtered to `sso.amazonaws.com` and read every page; delegation for other AWS services is unrelated. Bootstrap may repair a missing SSO delegate after org-infra discovery and registers it before delegated deployments. Steady-state management or assignment cleanup requires the correct existing delegate and refuses foreign SSO delegation. Fresh identity-disabled installations perform no Identity Center/delegation reads; disabling previously managed identity still requires the cleanup preflight. Run bootstrap to repair a missing delegate rather than bypassing the steady-state check.

`awaiting-prerequisites`/`awaiting-approval` JSON and exit 3 mean a resumable human
step. Follow the exact console-region or pipeline-execution instructions; do not
treat them as overall verification OK or delete stacks to force progress. The
first approval can need the org-infra administrator path before Identity Center
sets/groups exist. Follow [member-account setup](GETTING_STARTED.md#open-org-infra-before-identity-center-access-is-available)
for console role switching or CLI role-profile commands, then the
[approval walkthrough](GETTING_STARTED.md#approve-the-named-execution) for the
named execution. Resolve a current approval pause before starting more runs.
`control-plane-installed` covers only the completed initial organization run;
user enrollment, registrar changes and application installation remain separate.

Bootstrap observes the native pipeline execution for the exact committed revision
it seeded. It reuses a matching in-progress, paused or successful run, including
the automatic creation-triggered run; it does not call StartPipelineExecution.
If a pipeline definition update cancels that run, bootstrap can follow the
automatic replacement for the same commit on the current pipeline version. A
manual stop or ordinary failure is not a replacement case.
After approving that execution, **wait for its overall status to show Succeeded**,
including the post-approval **Reconcile** action, before rerunning unchanged
bootstrap source to finish the handoff. Accepted approval alone is not completion;
do not rerun bootstrap while foundation reconciliation is **In progress**.
If the execution fails, inspect its failed action and CloudFormation events
instead of repeatedly rerunning bootstrap. If a bootstrap error persists after
the matching execution succeeds, investigate that error separately; do not assume
it was only a timing issue or delete/recreate stacks to bypass it.
A new commit (including a generated-file commit) is a different revision
and legitimately needs its own execution/approval. If no matching revision becomes
visible within the timeout, inspect source-trigger wiring, effective Git push
destinations and native history; bootstrap does not hide a missing trigger by
queuing replacement work. Failed/stopped/superseded work requires inspection.

If **Reconcile** fails while publishing project access, inspect that build and
the `OrgForgeProjectAccess` function logs for the intended revision. The failure
blocks the downstream import action; it does not roll back completed foundation
work or grants. Do not delete or overwrite the installation binding, invoke the
function directly, or rerun bootstrap. Fix the reported issue and use the normal
approved organization pipeline path. Share project setup coordinates only from a
successful Reconcile action for the intended commit.

## Changing organization artifact encryption

New installations use AWS-managed artifact encryption and create no customer KMS
key. Older installations may have `OrgForgeArtifactKey` and artifacts encrypted
with it. The key's existing Retain policy preserves the key when a pipeline stack
update removes it from the template; old objects are not automatically re-encrypted.

Before upgrading an existing customer-key installation:

1. Record the old key ARN and identify the pipeline/build roles that read or write
   artifacts with it. Plan a staged migration with an org-infra administrator.
2. Preserve access to the old key with reviewed, separately managed grants or a
   key policy before changing the pipeline. Self-mutation can remove its old IAM
   key grants while that execution still needs old source/synth artifacts. Merely
   waiting for earlier executions to finish does not solve this transition.
3. Apply the new artifact settings and verify a new execution uses AWS-managed
   encryption. Keep the old key enabled and its necessary permissions until all
   older artifacts, including retained object versions, are expired or migrated
   and no execution still needs them.

Do not disable/delete the old key or drop its grants as an automatic cleanup step.
The retained key can continue to incur charges until its data is safely retired.
This change does not modify project-owned keys or encrypt project workloads.

## Placeholder-root synth

If synth warns about a placeholder root ID, discovery has not run. The default
is explicitly management-only preview; member/pipeline artifacts are omitted.
`orgForgeScope=all` requires complete discovered account context. Bootstrap's
`orgForgeBootstrap=true` synth remains management-only even after discovery;
native member deployment synthesizes its concrete targets separately. Never
deploy a placeholder-root template — OUs would target a nonexistent root.

## Wrong account / caller mismatch (wrong account guard)

Commands abort when the STS caller/organization disagrees with native installation identity (the wrong account case). Verify with `aws sts get-caller-identity --profile management` and inspect the native root. organization.generated.ts is only a disposable discovery hint; editing it cannot adopt foreign ownership.

## Renames rejected

Original account names/emails and project/environment identity bindings are immutable. CODE_ZIP source artifacts need no Git history: checks use live CloudFormation resources, outputs and the native manifest. Disable/remove preserves the original account/OU identity for reenable; changing a name or reusing a historical email under a new key is refused. Retained physical-name changes require explicit migration rather than orphan/recreate. Never bypass the guard by deleting a generated file, changing Git HEAD or removing the native registry.

## Disable/remove/reenable and interrupted assignment cleanup

Inactive accounts and retained platform repositories, keys, buckets and zones keep native ownership. Removing config never authorizes account closure. Org-forge does not own external application pipeline stacks and must not edit their stages or artifacts. Project teams are responsible for application initialization and shutdown. Reenable uses original owned resources and IDs; application decommissioning remains separate.

Identity disable deletes/waits only assignment-only stacks and preserves reusable groups/sets. An interrupted DELETE_IN_PROGRESS resumes its waiter; reenable finishes the recorded deletion before recreating assignments. No empty-resource template or inventory DeleteStack is used for cleanup. The V2 QUEUED pipeline serializes its own runs only: exclude concurrent bootstrap, phase-2, retirement, app transitions and manual permission/tag edits.

## Closing an account (90-day window)

Retirement reads live CloudFormation account inventory, checks the management caller and organization, and requires a known, inactive project account in the organization's paginated membership list for a new closure request. Historical foundation accounts remain protected even if their DNS feature is disabled or removed. Decommissioning is operator work: the required `--decommissioned` flag acknowledges it, not proof that workloads are gone.

Removing config never closes anything. Disable the environment and reconcile its platform baseline. Ordinary Reconcile preserves legacy author bridges; a bridge needs separately approved source-first deactivation. Arrange explicit assignment cleanup and decommission external workloads, DNS and pipelines.

Before requesting closure, verify the organization home Region is the Identity Center primary Region if you use Identity Center. Stop and drain grant writers and any writers of relevant legacy bridge stacks or IAM trust (including queued or active organization runs, manual changes and other automation). Keep them stopped until closure is requested. Then run `pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --access-writers-stopped --profile management`. The flag acknowledges your pause; it does not stop writers. The command checks native deactivation, recorded assignment cleanup, pending assignment creates, and surviving Identity Center assignments. Denied or incomplete reads block closure. The command does not revoke assignments for you or wait for human sessions to expire.

For a recorded legacy bridge, a dormant member template is not enough. The
command also reads the owned source stack and checks live `Author` and
`SourceDeploy` trust with `iam:GetRole`. If a past run left the bridge dormant
but the source roles still trust it, do not reactivate the bridge. Arrange a
separately approved source-only recovery and verify the trust change before
retrying closure. An interrupted member-stack intent still needs separate
recovery; the retirement command changes no bridge or trust policies.

The command uses `sso:ListRegions` to verify the active primary Region, not a replica. An empty home-Region instance list alone does not prove absence. In an installation with identity disabled and no recorded Identity Center targets, pass `--no-organization-identity-center` only after independently confirming the organization has no instance in any Region.

An accepted API request reports `closure-requested`, not immediate closure; with a recorded retirement intent, PENDING_CLOSURE reports `already-requested` and CLOSED reports `already-closed`. SUSPENDED/unknown states do not authorize a new closure. Closed accounts remain in the 90-day post-closure window (reopenable via AWS Support, residual bills possible) before permanent removal. Their original inventory identity remains reserved. Management and foundation accounts are protected and always refused.

The management root records a `retirements` receipt with the account identity,
verified stack ARNs/template fingerprints and pending closure intent **before**
CloseAccount, then records the accepted result. If the intent checkpoint fails,
no closure is requested. A failed request leaves the pending intent for inspection
and retry; it does not claim the account is closed. Exclude concurrent writers.

An accepted receipt archives that account's historical targets from executable
deployment/readiness work without deleting ownership history. Reconciliation no
longer assumes a role in an explicitly retired account. A crash after successful
closure but before the result checkpoint recovers from the pending receipt plus
live PENDING_CLOSURE, CLOSED or NOT_IN_ORGANIZATION state, using management-side
evidence only. Normal reconciliation or rerunning retirement can finish that
result checkpoint without member access or another CloseAccount request.

Missing, suspended or unexpectedly inaccessible accounts **without** retirement
evidence still fail closed; service errors alone never archive targets. Older
unjournaled closures and Support-reopened accounts require an explicitly reviewed
management recovery/migration: there is no automatic adoption or receipt-reset
flag. Even a pending retirement blocks config reactivation. Never erase receipt,
target or account history, reuse the reserved identity, or edit generated config
to bypass these checks. Project-owned workloads/pipelines and alternate admin
roles remain outside the platform's automated decommissioning guarantees.

## Inactive central zones after DNS opt-out

Turning dns.createHostedZone off preserves the owned zone template/resources; it does not orphan them. ParentZoneNameservers outputs join the actual NameServers list; ParentZoneId outputs are API IDs, not nameservers. Plan record migration and registrar changes explicitly, verify DNS, and do not manually delete still-owned zones without a reviewed ownership migration.

## What structural verification tells you

A failed earlier phase never reports readiness success. The label
`control-plane structure verified` reports configuration and wiring checks. It
does not establish that source events, artifact access, project deployments, or
runtime ECR access work. Application CDK owns its caller IAM, repositories and
role creation.

## Standalone import recovery

For invited members, use the [import recovery procedure](IMPORTED_ACCOUNT_ACCESS.md#pause-management-or-recover-an-interrupted-import).
The project retirement command cannot offboard imported accounts. Removing a
declaration does not revoke its assignments or remove resources.
