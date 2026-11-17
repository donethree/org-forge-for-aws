# Supervised live AWS test

This is an optional, disposable operator checklist. You can delete this file
without affecting installation or permanent documentation. Long-term onboarding
lives in [README Getting started](../README.md#getting-started).

These are **commands for you to run deliberately**, not evidence that a live test
has passed. Account creation and pipeline activity incur charges. Use a dedicated
standalone account/new organization without production workloads. This pilot
keeps DNS/prod/sandbox disabled and creates **three new member accounts**:
`org-infra`, `source` and one project beta account, in addition to your management
account. Account emails must not already belong to AWS accounts. Read the
[prerequisites](../README.md#prerequisites) and
[technical operating constraints](ARCHITECTURE.md#operational-constraints) first.

## 1. Prepare the management account and tools

1. Secure the account's root user with MFA and recovery/billing contacts. You can
   use existing administrator or root console access for the initial organization
   and Identity Center setup below; do not create root access keys.
2. In the AWS Organizations console, create an organization with **ALL features**
   using this standalone account. It becomes the management account. Verify the
   root's **SERVICE_CONTROL_POLICY is ENABLED**. Do not use an existing production
   organization for this first test.
3. Enable the **organization instance** of IAM Identity Center in `us-west-2`.
   Under **Instance configuration**, choose **Single-Region instance** and keep
   the default **AWS owned key** encryption and permission sets enabled. This
   avoids Identity Center KMS charges; **Multi-Region instance** creates
   customer-managed KMS keys and incurs charges. See [AWS instance options](https://docs.aws.amazon.com/singlesignon/latest/userguide/organization-instances-identity-center.html#instance-configuration-options).
   Keep the starter's identity groups/permission sets unchanged. The separate
   bootstrap administrator is created next; org-forge's groups are provisioned later.
4. Check Organizations account-creation quotas, deliverable email aliases and
   CodeCommit/CodePipeline availability for these accounts in `us-west-2`.
5. Install a current patched Node 22 version (at least 22.13), pnpm **11.10.0**,
   Git and AWS CLI v2. Follow [Create the management profile](../README.md#create-the-management-profile)
   to create the bootstrap administrator, configure SSO and verify the management
   account ID. Then clone your own copy of this repository and configure your Git author.

```bash
git clone <your-repository-url> org-forge-live-test
cd org-forge-live-test
git remote set-url --push origin disabled
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
node --version
pnpm --version
aws --version
aws sts get-caller-identity --profile management
```

Confirm the returned account ID is the intended management account. The last
command is read-only, but the installation command in step 3 is not.
The disabled `origin` push URL protects against accidentally pushing your test
configuration to the starter repository; fetching/pulling from `origin` still
works. It does not disable the separate `codecommit` remote used by bootstrap.

## 2. Configure one beta project and commit the source

```bash
pnpm install --frozen-lockfile
cp config/organization.config.example.ts config/organization.config.ts
```

For this pilot, replace the copied config with the following shape. Replace
**every uppercase placeholder** first; choose a unique organization slug, an
email domain you control and a working billing inbox. The imported starter keeps
the supported Identity Center/security configuration; no AWS IDs are supplied.

```ts
import starter from './organization.config.example.js';
import type { OrganizationConfigInput } from '../lib/config/schema.js';

const config = {
  ...starter,
  organizationName: 'YOUR-UNIQUE-LOWERCASE-SLUG',
  homeRegion: 'us-west-2',
  accountEmail: { domain: 'YOUR_EMAIL_DOMAIN', localPartPrefix: 'aws' },
  foundation: { ...starter.foundation, dns: { accountName: 'dns', enabled: false } },
  dns: { parentDomains: [], createHostedZone: false },
  billing: { alertEmails: ['YOUR_BILLING_EMAIL'] },
  projects: [{
    key: 'pilot',
    repository: 'pilot',
    delivery: { enabled: true, branch: 'main' },
    environments: {
      beta: {
        enabled: true,
        accountName: 'pilot-beta',
        email: 'YOUR_UNUSED_PROJECT_ACCOUNT_EMAIL',
        deployRegions: ['us-west-2'],
      },
    },
  }],
} satisfies OrganizationConfigInput;

export default config;
```

With this email strategy, the foundation uses `aws+org-infra@YOUR_EMAIL_DOMAIN`
and `aws+source@YOUR_EMAIL_DOMAIN`; test receipt of these aliases beforehand.
The project beta email is the explicit unused address you supplied. Use no more
than ten billing recipients, without duplicates.

```bash
pnpm config:check
pnpm exec tsc --noEmit
git add config/organization.config.ts
git diff --cached
git commit -m "Configure supervised org-forge pilot"
git status --short
```

Review that commit for secrets and ensure intended source/imports are committed.
Bootstrap rejects unrelated staged/unstaged/untracked deployment source. Its only
permitted generated-file exception is `config/organization.generated.ts`.

## 3. Preflight, then install the control plane

Because you created the organization in step 1, no creation flag is needed.

First inspect the fresh checkout's Git configuration. It should not already have
a `codecommit` remote or any URL/push rewriting for this pilot. If it does, stop
and resolve the destination explicitly before seeding (R06); do not overwrite an
unrelated remote. The second command below can exit 1 when no matching settings
exist, which is the expected clean case.

```bash
git remote -v
git config --show-origin --get-regexp 'url\..*\.(insteadof|pushinsteadof)|remote\.codecommit\.(url|pushurl)'
```

Then run preflight and explicitly authorize installation by invoking bootstrap:

```bash
pnpm org-forge:preflight -- --profile management --bootstrap
pnpm org-forge:bootstrap -- --profile management
```

Preflight is read-only; bootstrap creates/changes AWS resources, creates member
accounts and seeds the organization repository. Do not run it concurrently with
other foundation writers. If deliberately letting bootstrap create an absent
organization instead, its explicit `--create-organization` flag is the alternative
creation path—not an option for preflight. That path can pause for Identity Center
setup after creating the organization.

Follow JSON output and the process exit code:
- `awaiting-prerequisites` / exit **3**: resolve the named prerequisite, then rerun.
- `awaiting-approval` / exit **3**: inspect and approve the **named pipeline
  execution** in org-infra. Follow [Child-account access](ACCOUNT_ACCESS.md) for
  the account-ID lookup and exact console/CLI role setup. From your management
  administrator console, switch to org-infra's `OrganizationAccountAccessRole`;
  do not wait for Identity Center assignments this execution has not created yet.
  In the home region, open **CodePipeline → OrgForgeOrganizationPipeline →
  Execution**, select that execution, review its source commit/configuration, then
  **Foundation → ApproveFoundation → Review → Approve → Submit**. See the
  [full approval walkthrough](ACCOUNT_ACCESS.md#4-approve-the-bootstrap-pipeline).
- After approval, **wait for the entire named execution to show Succeeded**,
  including the post-approval **Reconcile** action. Accepted approval is not
  completion; do not rerun bootstrap while foundation reconciliation is still
  **In progress**. If the execution fails, inspect its failed action and follow
  [Recovery](RECOVERY.md) instead of rerunning immediately.
- Only after **Succeeded**, rerun bootstrap with unchanged source. It observes that seeded
  revision's execution instead of starting a duplicate. A new generated-file or
  configuration commit is a new revision and can require another approval.
  Run `pnpm org-forge:bootstrap -- --profile management` from the original checkout.
- `control-plane-installed` / exit **0**: initial organization pipeline succeeded;
  this is not yet a project workload acceptance result.

The organization repository is `organization` in **org-infra**, not `source`.
Before a subsequent bootstrap seed, address R06: verify the effective fetch and
**every push** URL of its `codecommit` remote match the printed org-infra repository
URL, with no divergent push URLs or Git URL rewrites. The tool does not fully
enforce that check for you.

```bash
git remote get-url --all codecommit
git remote get-url --push --all codecommit
```

## 4. Verify accounts, repository and access

After the approved reconciliation finishes, verify in the AWS consoles:
- Organizations contains org-infra, source and pilot-beta under the intended OUs;
  the management account is unchanged and there is no pilot prod/sandbox/DNS account.
- Org-infra contains `organization` and `OrgForgeOrganizationPipeline`; the
  intended source revision completed its synth/self-mutation/approved reconciliation.
- Source contains the protected **`pilot` CodeCommit repository** and its project
  foundation stack, including `OrgForgeSourceDeploymentRoleArn` output.
- Pilot-beta contains the native member baseline and project AuthorBridge.
- Identity Center has the expected groups/sets. Enroll your user/group memberships
  and verify intended account access, including the beta administrator path.
- Management CloudFormation inventory/ownership is healthy and termination
  protection is enabled; verify billing notification receipt separately.

Use [source deployment profiles](../README.md#source-access-profiles)
for the beta-admin → AuthorBridge → source Author/SourceDeploy path. Author is for
repository work; SourceDeploy is intentionally administrative in shared source.
Use [child-account access](ACCOUNT_ACCESS.md) to configure beta-admin first.
Never put management credentials into project code or pipeline configuration.

## 5. Exercise ongoing reconciliation and external project delivery

Use org-infra's organization repository for subsequent configuration changes.
Configure an authorized `org-infra-admin` profile using the
[permanent GitOps instructions](../README.md#5-use-the-organization-repository-for-ongoing-changes),
then explicitly clone the URL printed by bootstrap (use a new folder, not a
second initial bootstrap):

```bash
aws sts get-caller-identity --profile org-infra-admin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin codecommit credential-helper $@' \
    -c credential.UseHttpPath=true clone <printed-organization-clone-url> org-forge-organization
```

Confirm the returned caller account is org-infra before cloning. Edit a small
intended configuration change, run `pnpm config:check`, commit it, and push `main`
using the same command-local helper/profile. Approve the resulting organization
execution and verify reconciliation completes without recreating existing
identities. Check actual push destinations before any push. Do not use
budget-recipient changes for this first exercise (R11 remains open).
For example, change a budget threshold rather than its recipient list, inspect
the diff, and run from the new organization clone:

```bash
cd org-forge-organization
git config user.name "Your Name"
git config user.email "your-author-email@example.com"
pnpm install --frozen-lockfile
# Edit config/organization.config.ts, then:
pnpm config:check
git add config/organization.config.ts
git diff --cached
git commit -m "Exercise approved foundation reconciliation"
git remote get-url --all origin
git remote get-url --push --all origin
git -c credential.helper= \
    -c 'credential.helper=!aws --profile org-infra-admin codecommit credential-helper $@' \
    -c credential.UseHttpPath=true push origin HEAD:refs/heads/main
```

The `pilot` repository is initially only a repository/access handoff. Org-forge
does **not** ship or generate your application CDK/pipeline. Supply your project's
CDK app, then follow the [admin-run first install](../README.md#admin-run-first-install-per-project-once)
using source SourceDeploy credentials and beta's own administrator credentials
for target bootstrap. Verify a real project source event, pipeline run, workload
deployment and protected-branch/access behavior before declaring the pilot passed.
Account/repository creation alone is not end-to-end project delivery acceptance.

## 6. Stop safely if anything fails

Capture the execution/stack ID and events; follow [Recovery](RECOVERY.md).
Do not delete inventory stacks, recreate account identities or repeatedly rerun
against failed/nonterminal stacks. Deleting this checkout/config does not close
accounts or stop billing. External workload teardown is your responsibility;
account closure is a separate explicit, destructive retirement operation with a
90-day window. No teardown/retirement is part of this live-test procedure.
