# Project account access

Configure project profiles after the organization pipeline provisions your project,
then use the [profile/task table](#choose-the-access-path-for-your-task) below.
Foundation profiles and their initial SSO setup belong in
[Organization account access](ORG_ACCOUNT_ACCESS.md). For repository workflows,
use [Project Git access](GIT_ACCESS.md#project-repositories).

## Project account CLI setup

Wait for the **entire organization pipeline execution**, including **Reconcile**,
to show **Succeeded**. Then run the command for the access you need from your
organization's checkout:

```bash
pnpm profiles setup --project <key>
pnpm profiles setup --project-debug <key>
```

These are independent paths, not two mandatory steps for every user:

| Command | Prerequisite | What it configures |
| --- | --- | --- |
| `--project <key>` | Complete [administrator foundation setup](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup) with `--org`. | Environment administrator profiles, plus deployed Author, SourceDeploy and bridge profiles when delivery is enabled. No diagnostics login or assignment is required. |
| `--project-debug <key>` | Complete [foundation diagnostics setup](ORG_ACCOUNT_ACCESS.md#foundation-diagnostics-profiles-read-only) with `--org-debug`; enroll the separate diagnostics user in management and each intended project account. | Environment diagnostics profiles only. No administrator authentication or prior `--project` setup is required. |

Each command reuses its own established foundation SSO session; there is no new
project-specific wizard, account selection or profile-name argument. Management-backed
setup uses the management administrator. Diagnostics setup uses the separate diagnostics
user and reads inventory through `management-debug`, never through administrator,
Author, SourceDeploy or bridge credentials. Disabled diagnostics is an error for
`--project-debug`; neither command enables it automatically.

### Sign in and verify

Interactive setup requests a fresh login only for the selected identity. Open
the printed device-code URL in that user's dedicated browser profile or a fresh
private window without an existing portal/IdP login. Check the displayed user;
session names alone cannot prove different users. No default browser opens and
no global logout runs. The mandatory identity confirmation cannot be skipped
with `--yes`.

Setup discovers native account IDs and verifies callers before installing
profiles. Pending/missing enabled accounts or roles stop setup; retired accounts
are not added. Profiles for other projects and the other access path stay intact,
as do custom session names. A rerun refreshes only the matching access path.
`--dry-run` requires usable existing sessions, never logs in and installs nothing.
`--yes` accepts normal changes, not collisions or identity confirmation. See
[config safety and backups](ORG_ACCOUNT_ACCESS.md#preview-save-and-rerun).

An environment's default client region is its first configured deployment region,
or home region without an override. Profile creation does not prove deployment
privileges in every region. Repository/delivery-disabled projects omit delivery
roles. AuthorBridge roles are provided only for beta/prod, not for sandbox accounts.
A sandbox developer needs their own assigned permission set; these profiles do
not grant developer membership.

### Project diagnostics profiles (read-only)

`<key>-<env>-debug` profiles share the foundation diagnostics login, selecting
`OrgForgeDiagnostics` in their own actual environment account. No per-environment
wizard is needed. There is no `role_arn` or administrator/bridge chain. If the
assignment is missing, correct enrollment rather than choose administrator access.

They can read permitted stack/templates, infrastructure metadata and registered
pipeline build/deployment output—not runtime application logs, repository contents,
secrets or workload data APIs. Account sessions remain one hour; valid shared SSO
sessions can refresh them. See [diagnostics policy boundaries](DIAGNOSTICS_POLICY.md).

### Source access profiles

For delivery-enabled projects, setup reads actual deployed source/bridge roles
and verifies the `OrgForgeSourceDeploymentRoleArn` output. It never guesses the
`OfD` token or chooses an arbitrary environment as an upstream identity.

Author is for Git. The Author role cannot deploy or assume SourceDeploy. Put
`<key>-source-author`, or a selected beta/prod `<key>-<env>-source-author`, in
`codecommit::<region>://<profile>@<actual-repository-name>`. The repository is in
**source** and its name need not equal the project key. An assigned source
`CodeCommitDeveloper` direct SSO profile is also valid, subject to protected branch
denies. Do not use SourceDeploy, `source-admin` or diagnostics to bypass a denied
author push. Follow [project Git setup](GIT_ACCESS.md#project-repositories).

Generated operator chains renew the upstream `management` SSO login; a direct
developer profile renews its own login. GRC resolves the selected profile chain
without changing IAM/trust, account setup or CodeCommit resources.

SourceDeploy is intentionally administrative in the **shared source account**;
it is not an enforced per-project isolation boundary. It cannot substitute for
project approval or repository review. Never put management credentials into project
code or pipeline configuration. First pipeline installation uses SourceDeploy
for source and each target's own authorized administrator credentials; see the
[admin-run first install](GETTING_STARTED.md#admin-run-first-install).

## Choose the access path for your task

### Project profiles

Replace `<key>` with your project key and `<env>` with an enabled environment.
Delivery-role profiles exist only when their deployed roles are available;
environment bridge paths exist only for beta/prod, not sandboxes.

| Profile | What you can do with it |
| --- | --- |
| `<key>-<env>-admin` | Bootstrap that target account/region for a project's first pipeline installation, or troubleshoot its failed CloudFormation deployment when authorized. It does not grant access to sibling targets. |
| `<key>-<env>-debug` | Read that environment's stack status/templates and failed deployment events, plus build/deployment logs for pipelines explicitly registered in that environment. |
| `<key>-source-author` | Clone the project repository in source and push permitted branches using the operator path through `source-admin`. It cannot deploy or approve a pipeline. |
| `<key>-<env>-source-author` | Clone the same source-hosted repository and push permitted branches through the selected beta/prod AuthorBridge path. It cannot deploy or approve a pipeline. |
| `<key>-source-deploy` | Bootstrap source and install the project's pipeline stack there for the first time, using the operator path through `source-admin`. This is broad source-account access, not a per-project sandbox. |
| `<key>-<env>-source-deploy` | Bootstrap source and install the project's pipeline stack there through the selected environment's bridge. Despite the environment name, the deployment credentials are for **source**, not the target account. |
| `<key>-<env>-bridge` | Supply the intermediate AuthorBridge credentials used by the environment's source-author/source-deploy profiles. Select those final profiles for Git or source deployment, rather than using this bridge directly. |

Source-hosted pipeline inspection uses the foundation `source-debug` profile,
not an environment debug profile. See the
[organization profiles table](ORG_ACCOUNT_ACCESS.md#choose-the-access-path-for-your-task).
Pipeline approval and repository-console review use separately authorized
console identities, not Author, SourceDeploy or diagnostics as a shortcut.

Profiles select credentials; they do not create access or change your browser's
console identity. Source permissions, destination trust, SCPs and explicit denies
still apply. `OrganizationAccountAccessRole` is created automatically in new
Organizations member accounts, not invited accounts.

## Pipeline status and build/deployment logs

After diagnostics setup and registration of an installed pipeline:

```bash
pnpm pipeline status --project <key> --pipeline <actual-name>
pnpm pipeline logs --project <key> --pipeline <actual-name> --execution <execution-id>
```

Helpers select `source-debug` for source-hosted pipelines, or `<key>-<env>-debug`
for a registered same-project hosting environment. Discovery uses `management-debug`.
Profiles and regions are automatic; there is no administrator/default/environment
credential fallback. Source-hosted inspection needs `--org-debug` setup; the project
debug command adds environment profiles, not another source profile.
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
  setup with the intended user. Establish missing foundation profiles using
  `--org` or `--org-debug` respectively; do not copy keys or weaken trust.
- **Wrong account/role or collision:** inspect the named local profile. Setup
  refuses to retarget it or overwrite unrelated configuration.
- **Pending resources:** wait for the whole organization execution, including
  Reconcile. A push or approval does not mean provisioning finished.
- **Diagnostics read denied:** check the user, account assignment, region,
  completed enablement and reviewed pipeline/log registration. Do not retry
  with administrator credentials. See [diagnostics scope](DIAGNOSTICS_POLICY.md).
- **Configuration lock:** inspect the owning process before removing a stale
  lock; preserve backups and concurrent changes.
- **No pending approval:** inspect the intended pipeline revision/execution.
  Do not approve another execution to bypass a failure or expired approval.

For installation-state problems, see [Recovery](RECOVERY.md). For management and
foundation accounts, use [Organization account access](ORG_ACCOUNT_ACCESS.md).
