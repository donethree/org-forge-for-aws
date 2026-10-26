# F[ORG]E — Quickstart — first install and first project

Replace all example names, deliverable email addresses and domains before any
deployment. These commands are operator instructions, not live acceptance results.

## 1. Instantiate and configure

Use this template (one repository per AWS organization) or extract an archive made
with `pnpm org-forge:package -- --output <new-path.zip>`. Packaging needs Git/zip,
refuses dirty tracked trees and selected symlinks, and replaces local config with
examples/placeholders; it is not a secrets scan. Initialize a Git checkout before
bootstrap if starting from an archive.

```bash
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

Use Node >=22 and pinned pnpm 11.10.0. Edit organization.config.ts: organization
slug, supported home region, deliverable accountEmail strategy, required billing
alertEmails, foundation names, feature flags, domains and projects. For a small
initial control plane, use `projects: []`. Enabled identity supports the built-in
directory with exactly the example's three groups and six permission sets;
externalIdp and unknown mappings are rejected. Disabled identity accepts unused
empty mappings. Decimal budgets must be positive finite integer cents, sorted
and unique. Slugs, repository names, duplicate emails/domains and region catalog
membership validate before mutation.

## 2. Static check and manual prerequisites

```bash
pnpm config:check
pnpm test
pnpm synth
```

A placeholder-root synth is an offline preview, never a deployable discovery
result. Complete README manual steps: root MFA, Organizations ALL features,
deliverable emails, and the Identity Center organization instance when enabled.
Install Git and AWS CLI (CodeCommit helper), configure Git author/committer, and
commit the intended deployment source, including new/imported project files:

```bash
git add config/organization.config.ts config/projects
git commit -m "Configure organization"
```

Review the diff first; never commit credentials/secrets. Bootstrap refuses
unrelated staged files, unstaged tracked edits and untracked/ignored source imports.
Configuration must use committed repository source, not external local files or
ignored dependency/build/task directories. Only organization.generated.ts may
be dirty: bootstrap refreshes that disposable projection itself. Do not edit or
commit deployment source during bootstrap; its source fingerprint is rechecked
before management mutation, generated commit and seeding.
Prepare management credentials and registrar
access separately; nothing here promises anonymous CLI access.

## 3. Read-only preflight, then bootstrap

```bash
aws sts get-caller-identity --profile management
pnpm org-forge:preflight -- --profile management
pnpm org-forge:bootstrap -- --profile management
```

Approval actions are assigned on org-infra, where the organization pipeline lives.
Use those authorized human credentials for approval (or separately provisioned
operator access when identity is disabled). Preflight pins clients to homeRegion.
Bootstrap can repair missing SSO delegation, but refuses foreign SSO delegation.
Git seeding uses short-lived source-account credentials and a command-local AWS
credential helper: exact current HEAD goes to remote refs/heads/main without force.
Bootstrap commits only the generated projection; all intended source must already be committed.
Serialize bootstrap with pipeline/manual mutations. Inspect failed/nonterminal
stacks or native conflicts before retry; resumability is not unconditional recovery.

## 4. First project

```bash
cp config/projects/example.project.ts config/projects/payments.project.ts
# edit key, repository, explicit environment emails, regions and approvals
```

Import the project in organization.config.ts, validate and push the reviewed
configuration. The pipeline reconciles OUs/accounts, regional toolkits, baselines,
repositories, ECR, assignments and project pipelines from native CloudFormation
ownership. CODE_ZIP does not skip identity safety: Git history is never authority.
Account-only projects use `repository:false`; sandbox names cannot be beta/prod.

Project apps declare local aws-cdk v2/tsx tooling as needed and should commit a
pnpm lockfile. CodeBuild uses Node 22/pnpm 11.10.0 and frozen install when a lock
exists; a broken lock is an error, not permission for an unlocked reinstall.
The modern CDK bootstrap execution policy defines member deployment power (default
bootstrap is administrative within that account).

Use repository URI outputs/exported naming helpers, not a reconstructed readable
name: configurable service names carry stable hashes. Declare per-env
`runtimePullRoleNames: ['service-role/AppExecutionRole']` for exact runtime pulls.
Application CDK creates that role (ECS execution role, not normally the task role)
and grants GetAuthorizationToken on `*` plus repository-scoped pull actions.
Build/member publishers are project-scoped; undeclared runtime roles get no grants.

AMI sharing accepts only configured self-owned unencrypted images in homeRegion.
Sharing journals managed tuples with EC2 tags; unmarked grants are preserved.
Snapshots use the union of consumers; images disable cleans only recorded grants
in the historical images account. Missing/unreadable resources require inspection,
not a promise that retry always converges. See RECOVERY before editing tags.

Project CDK owns project DNS. Optional central parent zones remain owned when
inactive; use ParentZoneNameservers outputs for actual registrar nameservers,
not zone IDs. Registrar and DNS migration steps remain manual.

The final JSON distinguishes native/service structure from unverified live
acceptance. `control-plane structure verified` does not prove real events, KMS
artifact transfer, application deployment, runtime ECR access or AMI launch/use.
