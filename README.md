# F[ORG]E

Manage your AWS organization from a TypeScript configuration. F[ORG]E creates
accounts, repositories and access, then keeps them in sync through a GitOps
pipeline. Commit a configuration change, review it and approve the rollout.

## What it supports

- **Organizational units (OUs)** — organize foundation and project accounts.
- **Account provisioning** — create foundation accounts and project beta, prod
  and named sandbox accounts.
- **Repositories** — create CodeCommit repositories with protected branches and
  project-specific author access.
- **IAM Identity Center** — configure directory groups, permission sets, account
  assignments and delegated administration.
- **Read-only diagnostics** — opt-in `OrgForgeDiagnostics` access across managed
  accounts, with infrastructure metadata and verified organization-pipeline logs.
- **Service control policies (SCPs)** — apply organization guardrails.
- **Budgets** — set monthly spending thresholds and email alerts.
- **DNS** — optionally create parent Route 53 hosted zones.
- **GitOps** — reconcile organization changes through an approval-gated pipeline.
- **Account retirement** — close inactive project accounts after their workloads
  have been decommissioned, with retained ownership history.

## How it fits together

| Account | Purpose |
| --- | --- |
| Management | Owns the AWS organization, OUs, accounts and organization policies. |
| org-infra | Hosts the organization repository, GitOps pipeline and delegated Identity Center administration. |
| source | Hosts project repositories and their project-owned delivery pipelines. |
| dns (optional) | Hosts parent DNS zones. |
| Project accounts | Run beta, prod and sandbox workloads. |

You can start with just org-infra and source, and add projects later. F[ORG]E
creates new member accounts; it does not migrate existing accounts or workloads.

### Organization foundation, project-owned applications

F[ORG]E manages the organization foundation. Each project brings its own CDK
application, delivery pipeline, workloads and ECR push/pull permissions. The
platform provisions no project CDK toolkits and does not deploy application code.
Project teams own their application approvals, runtime permissions and cleanup.

Project repository access is separate from source-account deployment access.
The Author role is repository-only; SourceDeploy provides administrative access
for initial project pipeline installation. Projects share the source account;
that account is not an enforced cross-project isolation boundary.

### Reviewed changes and durable ownership

The organization repository lives in org-infra, separate from project repositories
in source. Its CodePipeline V2 pipeline queues configuration changes and requires
human approval before foundation reconciliation.

CloudFormation records resource ownership and account identities. Disabling a
configuration entry retains its account rather than closing or recreating it.
Account closure is a separate, explicit operation; management and foundation
accounts are protected from retirement.

### Costs and optional services

The default foundation does not create NAT gateways, databases, AWS Config,
GuardDuty, Security Hub or CloudTrail. Builds, pipelines, storage and optional
hosted zones still incur AWS charges. The organization pipeline uses AWS-managed
artifact encryption; projects choose their own encryption settings.

Monthly budget alerts default to **$1, $10 and $25**, with configurable thresholds
and direct email delivery to `billing.alertEmails`. Optional DNS provides parent
hosted zones; application DNS remains project-owned.

## Getting started

1. [Prerequisites](docs/PREREQUISITE.md) — prepare your management account, administrator
   access, tools and account email addresses.
2. [Getting started](docs/GETTING_STARTED.md) — install the foundation, approve the
   pipeline, set up account access and make your first configuration change.
   Project setup is optional and covered in the same guide.

## Reference

- [Account access](docs/ACCOUNT_ACCESS.md) — access paths, profile guidance and troubleshooting.
- [Git access](docs/GIT_ACCESS.md) — organization/project clone, push, pipeline access and approvals.
- [Diagnostics access](docs/GETTING_STARTED.md#read-only-diagnostics) — enable the dedicated read-only group and SSO profiles.
- [Architecture](docs/ARCHITECTURE.md) — account layout, ownership, trust and deployment design.
- [Recovery](docs/RECOVERY.md) — interrupted runs, retained resources and account retirement.
- [Pipeline readiness contract](docs/PIPELINE_READINESS.md) — what pipeline wiring checks verify.
- [Local development and packaging](docs/GETTING_STARTED.md#local-development-and-packaging) — checks and template archives.

One organization repository per AWS organization. This community template is not
affiliated with AWS or a replacement for AWS Control Tower; choose Control Tower
if you need an AWS-managed landing zone.
