# F[ORG]E

Manage your AWS organization from a TypeScript configuration. F[ORG]E creates
accounts, repositories and access, then keeps them in sync through a GitOps
pipeline. Commit a configuration change, review it and approve the rollout.

## What it supports

- **Organizational units (OUs)** — organize foundation and project accounts.
- **Account provisioning** — create foundation accounts and project beta, prod
  and named sandbox accounts.
- **Standalone imports** — manage an invited existing account without creating a project or adopting its workloads.
- **Repositories** — create CodeCommit repositories with protected delivery branches.
- **IAM Identity Center** — configure directory groups, permission sets, account
  assignments and delegated administration.
- **Local profile setup** — `pnpm profiles setup --org` configures administrator
  access; `pnpm profiles setup --org-debug` separately configures diagnostics.
  Device-code login avoids the default browser; the prerequisite management role
  is preserved. The project commands use your own SSO and explicit account IDs,
  never the management login. See [project account access](docs/PROJECT_ACCOUNT_ACCESS.md)
  for profile setup and the admin isolation requirement.
- **Simple CodeCommit Git** — install `git-remote-codecommit`, configure a
  profile-qualified `codecommit://` remote once, then use `git push codecommit`
  and `git pull --no-rebase codecommit`; see [Git access](docs/GIT_ACCESS.md).
- **Read-only diagnostics** — opt-in `OrgForgeDiagnostics` access across managed
  accounts, with infrastructure metadata and exact organization/registered project
  pipeline build/deployment logs; no application runtime logs.
- **Pipeline helpers** — `pnpm pipeline status --org` / `pnpm pipeline logs --org`,
  with project equivalents, automatically select diagnostics credentials.
- **Service control policies (SCPs)** — apply organization guardrails.
- **Organization CloudTrail** — archive management events in private S3 with
  administrator-only read access.
- **Budgets** — set monthly spending thresholds and email alerts.
- **DNS** — optionally create parent Route 53 hosted zones.
- **GitOps** — reconcile organization changes through an approval-gated pipeline.
- **Account retirement** — close inactive project accounts after their workloads
  have been decommissioned, with retained ownership history.

## How it fits together

| Account created | Purpose |
| --- | --- |
| management | Owns the AWS organization, OUs, accounts and organization policies. |
| org-infra | Hosts the organization repository, GitOps pipeline and delegated Identity Center administration. |
| source | Hosts project repositories. |
| dns (optional) | Hosts parent DNS zones. |
| Project accounts | Run beta, prod and sandbox workloads. |

You can start with just org-infra and source, and add projects later. F[ORG]E
creates new member accounts or can enroll existing invited accounts; it does not migrate workloads.

### Organization foundation, project-owned applications

F[ORG]E manages the organization foundation. Projects choose whether, how and
where to build and deploy. They own workloads, approvals, runtime permissions,
ECR policies and cleanup. The platform does not deploy application code or
require a pipeline, installer or toolkit. Direct project Git access is scoped
to one repository; it does not grant deployment or shared-source administration.

### CICD and GitOps for your Organization.

F[ORG]E  provisions the organization repository in org-infra account, separate from
project repositories in source account. F[ORG]E comes with AWS CodePipeline V2 pipeline  
that queues configuration changes and requires human approval. Once F[ORG]E is setup,
all routine operations like creating new projects, creating test/sandbox accounts,
creating prod accounts can be done with a simple check-in and approval in pipeline.

### Costs and optional services

F[ORG]E does not create NAT gateways, databases, AWS Config, GuardDuty, or
Security Hub. Builds, pipelines, storage and optional hosted zones still incur AWS
charges when outside of free tier. The organization pipeline uses AWS-managed
artifact encryption and not KMS; projects can choose their own encryption settings.

Monthly budget alerts default to **$1, $10 and $25**, with configurable thresholds
and direct email delivery to `billing.alertEmails`. 

## Getting started

1. [Prerequisites](docs/PREREQUISITE.md) — prepare your management account, administrator
   access, tools and account email addresses.
2. [Getting started](docs/GETTING_STARTED.md) — install the foundation, approve the
   pipeline, set up account access and make your first configuration change.
   Project setup is optional and covered in the same guide.

## Reference

- [Organization account access](docs/ORG_ACCOUNT_ACCESS.md) — foundation profile setup, concrete tasks and troubleshooting.
- [Project account access](docs/PROJECT_ACCOUNT_ACCESS.md) — project profile setup, Git, account administration and diagnostics.
- [Imported account access](docs/IMPORTED_ACCOUNT_ACCESS.md) — invite and enroll standalone accounts, then configure admin or diagnostics access.
- [Git access](docs/GIT_ACCESS.md) — organization/project clone, push, pipeline access and approvals.
- [Diagnostics access](docs/GETTING_STARTED.md#read-only-diagnostics) — enable the dedicated read-only group and SSO profiles.
- [Architecture](docs/ARCHITECTURE.md) — account layout, ownership, trust and deployment design.
- [Optional SCP catalog](docs/SCP_CATALOG.md) — choose built-in controls for the root or a project OU.
- [Recovery](docs/RECOVERY.md) — interrupted runs, retained resources and account retirement.
- [Pipeline readiness contract](docs/PIPELINE_READINESS.md) — what pipeline wiring checks verify.
- [Local development and packaging](docs/GETTING_STARTED.md#local-development-and-packaging) — checks and template archives.

One organization repository per AWS organization. This community template is not
affiliated with AWS or a replacement for AWS Control Tower; choose Control Tower
if you need an AWS-managed landing zone.
