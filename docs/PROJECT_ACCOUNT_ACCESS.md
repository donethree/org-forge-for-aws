# Project account access

Configure project profiles after the organization pipeline provisions your project,
then use the [profile/task table](#choose-the-access-path-for-your-task) below.
Foundation profiles and their initial SSO setup belong in
[Organization account access](ORG_ACCOUNT_ACCESS.md). For repository workflows,
use [Project Git access](GIT_ACCESS.md#project-repositories).

## Project account CLI setup

Project access uses the `1.0` project template. Declare `templateVersion: '1.0'`
when creating a project in `config/organization.config.ts`.

Direct project setup uses your own IAM Identity Center login. It does not require
organization config, `--org`, `--org-debug`, or a management login. The CLI does
not create assignments.

Enter the project's account IDs on the command line. The operator can find them
in `ORG_FORGE_PROJECT_PROFILE_BINDING` in the successful **Reconcile** logs for the
intended commit and share the account IDs, access alias, repository coordinates,
IAM Identity Center Region (`ssoRegion`), and approved AWS access portal URL with
the user. No JSON file is required. The operator manages group membership separately.

For a repository-only project, pass the source account. If you already have an
`[sso-session my-sso]` in your local AWS config, use its name. Set `SOURCE_ACCOUNT_ID`
to the source account ID supplied by your operator, and replace the project key
and session name with your own:

```bash
pnpm profiles setup --project handbook --source-account "$SOURCE_ACCOUNT_ID" --sso-session my-sso
```

Without an existing session, supply the portal URL and IAM Identity Center Region:

```bash
pnpm profiles setup --project handbook --source-account "$SOURCE_ACCOUNT_ID" \
  --sso-start-url https://example.awsapps.com/start --sso-region us-west-2
```

Replace the examples with your actual values. Repeat `--env-account` for each
environment to configure, setting `BETA_ACCOUNT_ID` and `PROD_ACCOUNT_ID` to the
supplied IDs in this example. Omit `--source-account` for account-only projects;
`--project-debug` accepts only environment accounts:

```bash
pnpm profiles setup --project app --source-account "$SOURCE_ACCOUNT_ID" \
  --env-account "beta=$BETA_ACCOUNT_ID" --env-account "prod=$PROD_ACCOUNT_ID" --sso-session my-sso
pnpm profiles setup --project-debug app --env-account "beta=$BETA_ACCOUNT_ID" --sso-session my-sso
```

Use `--alias <alias>` if the project's access alias differs from its key. The
helper verifies that your user has the expected role in each supplied account; it
does not discover which account belongs to each project environment. Use the
account mapping from the operator.

| Command | Profiles it can configure if assigned |
| --- | --- |
| `--project <key>` | `of-<alias>-git`, `of-<alias>-merge`, `of-<alias>-<env>-admin` |
| `--project-debug <key>` | `of-<alias>-<env>-debug` |

Ordinary Git writes are limited to `feature/*` on the bound repository.
Separately enrolled maintainers use the merge profile to review, approve, and
squash-merge PRs to the configured delivery branch. The merge role does not grant
direct pushes or pipeline approval. Every environment beginning with `prod`,
including `prod1` and `prod-2`, requires a production grant.

### Sign in and verify

Interactive setup requests a fresh login at the selected portal, even when
`--sso-session` supplies the portal settings. Open the printed device-code URL
in that user's dedicated browser profile or a fresh
private window without an existing portal/IdP login. Check the displayed user;
session names alone cannot prove different users. No default browser opens and
no global logout runs. The mandatory identity confirmation cannot be skipped
with `--yes`.

Setup uses a separate `orgforge-project-sso-…` session per portal and AWS config
file. Use a separate `AWS_CONFIG_FILE` to keep two project identities apart; do
not copy the generated session section to another config. Setup queries the signed-in
user's access portal, then confirms exact account and role through STS. It
installs no profiles if none are assigned or if verification fails. `--dry-run`
previews candidates offline without checking assignments. `--yes` accepts normal
changes, not collisions or identity confirmation. Unrelated config stays intact.

Profiles default to the IAM Identity Center Region, which is also the repository
Region in the supported layout. To use a different client Region for an
environment, specify `--env-account "beta=$BETA_ACCOUNT_ID@us-east-1"`.
Account-only projects (`repository: false`) have no Git or merge profile.
Full-admin grants cover only the assigned account, subject
to organization guardrails. The operator verifies those controls before enabling
live grants. Access setup does not recheck isolation or require a project pipeline.

### Project diagnostics profiles (read-only)

Direct `of-<alias>-<env>-debug` profiles read status for environment-local
`orgforge-local-*` pipelines and explicitly named streams in
`/orgforge/project-debug/` log groups, not logs in shared `source`. Use the exact
resource name and environment Region with `aws codepipeline get-pipeline-state`
or `aws logs get-log-events`. The operator helpers below use different grants.

### Source access profiles

For direct access, use `codecommit::<repo-region>://of-<alias>-git@<actual-repository-name>`
with `git-remote-codecommit`. Get the exact repository name, account and Region
from the operator, not the project key. Use the separate merge grant for delivery
branch review, approval and squash merge. Follow [project Git setup](GIT_ACCESS.md#project-repositories).
Never put management credentials into project code or pipeline configuration.

## Choose the access path for your task

### Project profiles

Replace `<alias>` with the project's access alias and `<env>` with an assigned environment.

| Profile | What you can do with it |
| --- | --- |
| `of-<alias>-git` | Read the exact repository, push feature branches and open pull requests. |
| `of-<alias>-merge` | Review, approve and squash-merge into the configured delivery branch. |
| `of-<alias>-<env>-admin` | Administer only that assigned account, subject to its guardrails. |
| `of-<alias>-<env>-debug` | Read the permitted environment-local pipeline status and log streams. |

CLI profiles do not change your browser's console identity. If a project uses a
pipeline, its owner supplies its runbook and any separate approval access.

## Pipeline status and build/deployment logs

These are operator-only helpers and still require the authorized `management-debug`
discovery path. Direct project debug profiles are not a substitute. After operator
diagnostics setup and registration of an installed pipeline:

```bash
pnpm pipeline status --project <key> --pipeline <actual-name>
pnpm pipeline logs --project <key> --pipeline <actual-name> --execution <execution-id>
```

Helpers select `source-debug` for source-hosted pipelines, or `<key>-<env>-debug`
for a registered same-project hosting environment. Discovery uses `management-debug`.
Profiles and regions are automatic; there is no administrator/default/environment
credential fallback. Source-hosted inspection needs `--org-debug` setup. For an
environment-hosted pipeline, follow the [operator diagnostics setup](ORG_ACCOUNT_ACCESS.md#operator-diagnostics-for-an-environment-hosted-pipeline).
The direct project debug command does not configure that profile.
Without `--execution`, the newest execution ID/revision is printed prominently.
For rollout/approval decisions, select the exact intended execution instead.

Register an **already installed** project pipeline in the project's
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
pipeline and its CodeBuild jobs belong to the registered stack/nested lineage and
installs exact account/region/log-group grants. No IDs or group ARNs need copying.
Register only dedicated build/deployment groups, not groups shared with runtime
workloads. Cross-account CloudFormation deployment actions remain inspectable;
remote CodeBuild actions/jobs outside that stack lineage are unsupported.
F[ORG]E does not create or adopt the project application pipeline.

Logs follow actual action/build IDs, including batch children/prior attempts, for
the selected execution. `--action <stage/action>` narrows output; `--limit <count>`
sets a total event limit (default 200, maximum 20000). Output reports truncation,
pending/no-log actions, unsupported providers and partial/denied reads.
CloudFormation/manual actions without CodeBuild streams have metadata, not
fabricated logs. Incomplete supported stream reads exit nonzero. Query success
is not deployment success; helpers never approve, retry, start, deploy or delete.

Build output can contain source data or secrets; exact group grants do not sanitize
it. Treat membership as access to approved build output. Helpers neither retrieve
runtime groups nor save/upload logs by default. Changed/unregistered groups need
a normal reviewed scope refresh; old logs may become unreadable. Never expand
access automatically after an `AccessDenied`.

## Troubleshooting

- **Missing/expired login:** rerun the matching `--project` or `--project-debug`
  setup with the intended user. Do not copy keys or weaken trust.
- **Wrong account/role or collision:** inspect the named local profile. Setup
  refuses to retarget it or overwrite unrelated configuration.
- **Pending resources:** wait for the whole organization execution, including
  Reconcile. A push or approval does not mean provisioning finished.
- **Project debug read denied:** check the account assignment, environment Region
  and exact resource name. For operator diagnostics, check the separately
  reviewed registration and the [diagnostics scope](DIAGNOSTICS_POLICY.md).
- **Configuration lock:** inspect the owning process before removing a stale
  lock; preserve backups and concurrent changes.
- **No pending approval:** inspect the intended pipeline revision/execution.
  Do not approve another execution to bypass a failure or expired approval.

For installation-state problems, see [Recovery](RECOVERY.md). For management and
foundation accounts, use [Organization account access](ORG_ACCOUNT_ACCESS.md).
