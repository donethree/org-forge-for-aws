# F[ORG]E

*Run your own AWS organization from a TypeScript/CDK template, managed end to end through GitOps.*

F[ORG]E — bootstraps a small AWS organization from config: foundation and project accounts, Identity Center access, service control policies, DNS, and shared services, all applied by a pipeline living inside your own accounts. There is no always-on control plane outside your organization; every change is a config commit with validate → approve → deploy, and CDK->CloudFormation is the only deployment mechanism.

## How it works

1. Create a repo from this template (one repo per AWS organization).
2. Fill in `config/organization.config.ts` (accounts, email, region, domains, access, projects).
3. Do the one-time manual steps below + run `pnpm org-forge:bootstrap`.
4. Normal supported changes are config commits handled by the organization pipeline in `org-infra`. Inspect partial failures and ownership conflicts before recovery; do not create replacement accounts to bypass them.

## Manual steps (console/human — cannot be automated)

- **Secure the management/root account**: root MFA, recovery email, payment and contact data. Verify in the console; automation cannot do this for you.
- **Enable AWS Organizations with ALL features** (not consolidated billing only). The bootstrap validates the feature set and refuses otherwise.
- **Prepare unique, deliverable member-account email addresses** (e.g. `aws+org-infra@example.com` — plus-addressing only if your mail provider supports it). Do not point these at DNS this project will later own.
- **Identity Center, when enabled**: enable its organization instance in the home region from the management console (AWS account access mode, built-in directory). The tooling discovers it; it does not create the instance. External IdP configuration is currently rejected. Delegated administration to org-infra is automated by bootstrap; the supported groups and permission sets must keep their documented mappings. Identity-disabled fresh installs skip identity/delegation work; approval still needs separately authorized human credentials.
- **Domains/registrar**: approve registration/contact changes and update nameservers manually. Project zones belong to project CDK. Set `dns.createHostedZone: true` only for bare parent zones in the dns account. Use the actual project nameserver outputs or CentralDomainStack `ParentZoneNameservers*` outputs, not `ParentZoneId*` zone IDs. DNS migration is never automatic; opting out preserves native zone ownership.
- **Run the bootstrap** from a Git checkout with Node >=22, pinned pnpm dependencies, Git, AWS CLI (including its built-in CodeCommit credential helper), and management-account CLI credentials. Configure a Git author and commit intended configuration/imported project files first; leave no unrelated staged changes or uncommitted source. Bootstrap checks these prerequisites before management mutation, commits only the generated projection, and seeds the same validated source to remote `refs/heads/main` without force-pushing. Git network calls use short-lived source-account credentials and command-local helper configuration, not the operator's management profile; no credentials are written to remote URLs or Git config.

## Quick commands

```bash
cp config/organization.config.example.ts config/organization.config.ts
# edit organization.config.ts for your naming, email, region, projects
pnpm config:check
aws sts get-caller-identity --profile management
pnpm org-forge:preflight -- --profile management   # read-only dry run, zero changes
pnpm org-forge:bootstrap -- --profile management   # one-time control-plane bootstrap
pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --decommissioned --profile management
pnpm org-forge:package -- --output dist/org-forge-template.zip
pnpm test && pnpm synth
```

New projects: copy `config/projects/example.project.ts` to `config/projects/<key>.project.ts`, import it in `organization.config.ts`, push. The pipeline creates the OU, beta/prod/sandbox accounts, repo, pipelines, and access (DNS lives in project CDK, plus an opt-in bare central zone). Removing config never closes accounts — closure is only via `org-forge:retire-account`.

## Cost drivers (approximate, region-dependent)

IAM Identity Center (no per-user charge for account access), CodeCommit/CodePipeline/CodeBuild usage, artifact S3 + KMS key, Route 53 hosted zones in project accounts (~$0.50/zone/month + queries — this repo creates no zones by default; opt-in bare parent zones via `dns.createHostedZone`), ECR storage in the images account (per-project repos; pushes fenced to that project's pipeline and member roles), AMI launch sharing (no per-AMI charge; new versions ship as config commits). AWS Config, GuardDuty, Security Hub, CloudTrail, NAT gateways, and databases are NOT enabled by default. See `docs/ARCHITECTURE.md` for the cost discipline.

## Budget alerts (on by default)

The optional `deny-unencrypted-s3-uploads` entry in `security.extraScps` is **off by default**. It requires explicit S3 encryption request headers; bucket-default encryption alone does not satisfy it. Test the policy in a disposable canary OU, including CDK asset uploads, pipeline artifacts, and AWS service writers, before enabling it at the root. `scpGuardrails: false` disables optional policies.

Three monthly actual-spend budgets ($1, $10, $25 — override via
`billing.monthlyThresholdsUsd`) email every address in the required
`billing.alertEmails` list when the org bill crosses each threshold.
Budgets email directly (no SNS topic, no confirmation step — alerts arrive
from AWS as-is; check spam filters and verify receipt after first deploy).

## Docs

- `docs/QUICKSTART.md` — first install and first project, step by step.
- `docs/ARCHITECTURE.md` — accounts, GitOps loop, trust model.
- `docs/RECOVERY.md` — interrupted runs, failed stacks, wrong account, closures.

## About this template

Create a repo from this template to start your own organization repo (one repo per AWS organization). This is a community-maintained project built on AWS services. It is not affiliated with AWS, and it is not a replacement for AWS Control Tower — choose Control Tower if you want an AWS-managed landing zone. org-forge is for operators who want a small, native-CloudFormation, Git-driven organization with no always-on control plane.

## Native ownership and verification boundaries

CloudFormation is the durable ownership authority, including inactive accounts
and retained resources. Generated files and temporary live context are disposable
projections, never Git-HEAD ownership authority. There is no separate application-state
backend or state bucket; normal pipeline artifact S3/KMS storage still exists.

Disable/remove is not retirement. Identity disable removes managed assignments
but preserves original groups/permission sets. Repository disable or project removal
fences old automation while retaining repositories, artifacts and ownership for
reenablement. Account closure requires the explicit retirement command above;
`--decommissioned` acknowledges operator work, not an automated workload scan.

The V2 QUEUED organization pipeline serializes its own runs, not manual commands.
Exclude concurrent bootstrap, phase-2 and retirement writers. Local tests check
contracts; `control-plane structure verified` means native definitions and
read-only service configuration matched. Real event delivery, KMS artifact
transfer, application deployment, runtime ECR use and AMI launch remain separate,
explicitly authorized live acceptance tests.

Bootstrap requires committed deployment source (including imported project files),
with no unrelated staged changes or unstaged/untracked source. Only the generated
projection may be dirty; bootstrap rechecks the source fingerprint before seeding.
Configuration must not import external local files or disposable ignored trees.
Packaging requires Git and `zip`, a clean tracked tree, and a new output path.
It archives approved committed blobs, excludes local config/generated IDs,
custom projects, dependency/state trees and hidden credentials, and inserts safe
example/default/placeholder configuration. Selected symlinks are rejected. This
path sanitation is **not a secrets/security certification of arbitrary source
text**; review anything you publish.

## Runtime ECR access

Declare exact per-environment `runtimePullRoleNames` (for example,
`service-role/AppExecutionRole`) to admit workload image pulls from that
project's retained ECR repository. Undeclared roles and other projects are not
admitted. For ECS this is normally the **execution role**, not the application
task role; for other runtimes declare the role that actually pulls the image.

Your application CDK creates these roles and attaches caller-side
`ecr:GetAuthorizationToken` on `*`, plus `ecr:BatchCheckLayerAvailability`,
`ecr:BatchGetImage` and `ecr:GetDownloadUrlForLayer` on the repository ARN.
Org-forge does not create runtime roles or grant them publishing/deployment
permissions. Repository admission alone is not a substitute for caller IAM
permissions, and local policy checks are not a live push/pull acceptance test.
