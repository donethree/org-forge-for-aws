# F[ORG]E — Quickstart — first install and first project

**Implemented foundation; live AWS acceptance remains pending.** Use the
[README Getting started](../README.md#getting-started)
for the permanent installation and ongoing GitOps instructions. Application pipeline
installation remains project-owned. These are operator instructions, not a live
acceptance result or a production-readiness certification.

## 1. Instantiate and configure

Use this template for one organization repository, or extract an archive from
`pnpm org-forge:package -- --output <new-path.zip>`. Packaging requires Git/zip,
refuses dirty tracked trees and selected symlinks, and inserts safe placeholders.
It is not a secrets scan. Initialize Git before bootstrap if using an archive.
If cloning the starter repository, run `git remote set-url --push origin disabled`
immediately after entering the clone, before editing configuration. This blocks
accidental pushes to that `origin` while preserving fetch/pull; see
[Clone and install](../README.md#1-clone-and-install). Do not disable the intended
push destination when working in a clone of your CodeCommit organization repository.

```bash
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

Use a current patched Node 22 release (at least 22.13) and pnpm 11.10.0. Edit organization.config.ts: organization slug,
supported home region, deliverable accountEmail strategy, billing.alertEmails,
foundation names, features and domains. The starter has no project declarations.
Identity Center supports the built-in directory, three supported groups and six
permission sets. External IdPs/unknown mappings reject before mutation. Disabled
identity needs no unused mappings. Budgets are sorted positive finite integer
cents; repository names, duplicate emails, domains and regions are validated.

## 2. Static checks and human prerequisites

```bash
pnpm config:check
pnpm test
pnpm synth
```

An undiscovered placeholder-root synth is an offline preview, never permission to
deploy. Secure root/MFA, use Organizations ALL features with SERVICE_CONTROL_POLICY
ENABLED on the organization root, prepare deliverable
emails and enable a single-Region Identity Center organization instance with the
default AWS owned key when needed. Enroll humans and group memberships explicitly.
Set up Git author and the AWS CLI CodeCommit helper.
Follow [Create the management profile](../README.md#create-the-management-profile)
for the administrator login used by bootstrap, then commit all intended source/imported declarations:

```bash
git add config/organization.config.ts
git commit -m "Configure organization"
```

Review first; never commit secrets. Bootstrap refuses unrelated staged changes,
unstaged/untracked source imports and external local/ignored-tree configuration
imports. Only organization.generated.ts may be dirty. Do not change source while
bootstrap is running; its committed fingerprint is rechecked before seeding.

## 3. Preflight and bootstrap (after deployment sign-off only)

If the authorized management account has no organization, bootstrap's explicit
`--create-organization` flag creates one with ALL features as a separate mutation.
It never upgrades an existing billing-only organization or adopts member accounts.
An unreadable/denied organization is not treated as absent. First invocation:

```bash
# Only after deployment authorization, with committed source and secured credentials:
pnpm org-forge:bootstrap -- --profile management --create-organization
```

If enabled Identity Center is missing, JSON `awaiting-prerequisites` names the
management console and home region; exit 3 means incomplete, not failed deployment
or success. Enable the organization instance there, then rerun without needing
the creation flag. No stack mutations precede this prerequisite check. An explicitly
created organization is not rolled back if later checks fail.

`org-forge:preflight -- --profile management --bootstrap` is read-only initial
preflight. It permits an absent native root and missing SSO delegation that
bootstrap can repair. Without `--bootstrap`, preflight requires steady ownership
and delegation. Foreign SSO delegation always refuses. Preflight never accepts
`--create-organization` and makes no mutations.

Approval actions are assigned on org-infra for the organization pipeline. JSON
`awaiting-approval` and exit 3 identify the exact pipeline/execution. A rerun reports
an existing native approval pause instead of queuing another run behind it.

1. Follow [Child-account access](ACCOUNT_ACCESS.md) for the account-ID lookup and
   console/CLI role setup. For the first approval, open your **management
   administrator** console session and **Switch role** to org-infra's
   `OrganizationAccountAccessRole`; do not wait for new Identity Center assignments.
2. In org-infra's home region, open **CodePipeline →
   OrgForgeOrganizationPipeline → Execution** and select the execution ID bootstrap
   named. Review its source/configuration, then **Foundation → ApproveFoundation →
   Review → Approve → Submit**. Follow the
   [full approval walkthrough](ACCOUNT_ACCESS.md#4-approve-the-bootstrap-pipeline);
   do not start another execution.
3. **Wait for the entire named pipeline execution to show Succeeded**, including
   the post-approval **Reconcile** action. Approval being accepted is not
   completion; foundation creation/updates continue afterward. Do not rerun
   bootstrap while it is **In progress**. If it fails, inspect the failed action
   and follow [Recovery](RECOVERY.md).
4. Only after **Succeeded**, rerun from the same checkout with unchanged source:

   ```bash
   pnpm org-forge:bootstrap -- --profile management
   ```

Enroll users/group memberships after the pipeline creates the supported groups;
then use [assigned Identity Center access](ACCOUNT_ACCESS.md#5-ongoing-access-through-identity-center).
Identity-disabled installs still need authorized human approval. `control-plane-installed` means the
initial organization pipeline succeeded, not human enrollment or application
acceptance. Bootstrap seeds the org-infra organization repository with the exact
committed HEAD to remote refs/heads/main
without force; current seeding uses scoped member-session Git helpers. Native
failed/nonterminal/conflicting ownership requires inspection, not blind retries.

## 4. Project declaration and external delivery ownership

Register a project in organization.config.ts with a stable key, repository name
or `false`, explicit account names/emails and enabled environments/regions. Sandbox
names cannot be beta/prod. A declared repository exists independently of account
readiness. Account-only projects cannot enable delivery. Repository delivery
defaults to `{ enabled: true, branch: 'main' }`.

Organization CI owns OUs/accounts, repositories and access. CODE_ZIP does not need
Git history for ownership: CloudFormation is authority. No application pipeline,
application CDK or ECR/AMI sharing framework is generated here, and the platform
provisions no project CDK toolkits.

Each external project owns its standard Node/pnpm CDK app, committed lockfile,
one self-updating pipeline, tests, approval and immutable release promotion.
Runtime roles, image policies, application artifacts and decommissioning belong
there. Project code must never run with organization-management credentials.

The first install is admin-run, once per project: use the source deployment
credential path below, push the project CDK through the protected branch, run
`npx cdk bootstrap` in the source account, then in each member account/region
the pipeline targets, using that target's own admin session, run
`npx cdk bootstrap --trust <source-account-id> --cloudformation-execution-policies arn:aws:iam::aws:policy/AdministratorAccess`
(standard CDK Pipelines cross-account bootstrap), and finally `npx cdk deploy`
the pipeline stack. From then on the project's own pipeline self-updates on
every push; do not work around the protected-branch rules with shared-source
administrator permissions.

### Source deployment credentials

The account handoff supplies the source account ID, the beta/prod project bridge
ARN and `OrgForgeSourceDeploymentRoleArn` from the native foundation stack.
The bridge's `OfD<token>` prefix is shared by that project's source roles.
Replace the example placeholders below with those nonsecret coordinates in your
local AWS configuration. `beta-admin` is your existing supported beta admin
profile; a prod admin profile works through its corresponding member bridge too.
See [child-account CLI access](ACCOUNT_ACCESS.md#3-cli-assume-the-child-role-with-a-named-profile)
if you still need to configure that member administrator profile.

```ini
[profile project-bridge]
source_profile = beta-admin
role_arn = arn:aws:iam::<beta-account-id>:role/OfD<token>-AuthorBridge
region = <home-region>

[profile project-source-deploy]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-SourceDeploy
region = <home-region>

[profile project-source-author]
source_profile = project-bridge
role_arn = arn:aws:iam::<source-account-id>:role/OfD<token>-Author
region = <home-region>
```

Use `project-source-deploy` for the source account's standard bootstrap and
initial pipeline deployment; use `project-source-author` for repository
authoring. This configures local credential selection, not IAM permissions.
The Author role deliberately cannot deploy or assume SourceDeploy. Default
installation-wide OrgAdmins can alternatively use their existing source admin
session. A beta-only session is not automatically an administrator of sibling
target accounts: target bootstrap requires that target's authorized admin
credentials before standard source-account bootstrap trust is installed.

SourceDeploy has broad source-account administrative authority, not enforced
cross-project isolation. Inactive delivery denies the platform-provided bridge
and source-role path after IAM propagation; it does not revoke alternative roles
an administrator created or stop an external project's pipeline.

Project CDK owns application DNS. Optional `dns.createHostedZone` creates bare
parent zones only. Retain inactive ownership and use actual ParentZoneNameservers
outputs for manual registrar changes, never zone IDs. Migration is not automatic.

`control-plane structure verified` and its JSON unverified list do not prove real
events, KMS transfers, external pipeline installation or beta/prod acceptance.
