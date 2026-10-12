# org-forge-for-aws

*Fork a TypeScript/CDK template, bootstrap your own AWS organization, and manage its accounts, access, policies, and shared services through GitOps.*

Community-maintained project built on AWS services. Not affiliated with AWS, and not a replacement for AWS Control Tower — choose Control Tower if you want an AWS-managed landing zone. org-forge is for operators who want a small, native-CloudFormation, Git-driven organization with no always-on control plane.

## How it works

1. Create a repo from this template (one repo per AWS organization).
2. Fill in `config/organization.config.ts` (accounts, email, region, domains, access, projects).
3. Do the one-time manual steps below + run `pnpm org-forge:bootstrap`.
4. From then on, every change — new accounts, DNS, access, policies — is a config commit handled by the organization pipeline in `org-infra`. No manual account creation, ever.

## Manual steps (console/human — cannot be automated)

- **Secure the management/root account**: root MFA, recovery email, payment and contact data. Verify in the console; automation cannot do this for you.
- **Enable AWS Organizations with ALL features** (not consolidated billing only). The bootstrap validates the feature set and refuses otherwise.
- **Prepare unique, deliverable member-account email addresses** (e.g. `aws+org-infra@example.com` — plus-addressing only if your mail provider supports it). Do not point these at DNS this project will later own.
- **Enable the IAM Identity Center organization instance** from the management console (AWS account access mode, not applications-only). Pick the built-in directory for solo setups or connect your identity provider. The tooling discovers the instance afterwards — it never tries to create one via API.
- **Domains/registrar**: register or transfer domains separately and approve any registrar contact verification. DNS migration is never automatic.
- **Run the bootstrap** from a machine with management-account CLI credentials.

## Quick commands

```bash
cp config/organization.config.example.ts config/organization.config.ts
# edit organization.config.ts for your naming, email, region, projects
pnpm config:check
aws sts get-caller-identity --profile management
pnpm org-forge:preflight -- --profile management   # read-only dry run, zero changes
pnpm org-forge:bootstrap -- --profile management      # one-time control-plane bootstrap
pnpm org-forge:retire-account -- --account-id <id> --confirm <id> --profile management
pnpm test && pnpm synth
```

New projects: copy `config/projects/example.project.ts` to `config/projects/<key>.project.ts`, import it in `organization.config.ts`, push. The pipeline creates the OU, beta/prod/sandbox accounts, repo, pipelines, DNS, and access. Removing config never closes accounts — closure is only via `org-forge:retire-account`.

## Cost drivers (approximate, region-dependent)

IAM Identity Center (no per-user charge for account access), CodeCommit/CodePipeline/CodeBuild usage, artifact S3 + KMS key, Route 53 hosted zones (~$0.50/zone/month + queries — the template defaults to shared zones and no zones until needed), ECR storage. AWS Config, GuardDuty, Security Hub, CloudTrail, NAT gateways, and databases are NOT enabled by default. See `docs/ARCHITECTURE.md` for the cost discipline.

## Budget alerts (on by default)

Three monthly actual-spend budgets ($1, $10, $25 — override via
`billing.monthlyThresholdsUsd`) email every address in the required
`billing.alertEmails` list when the org bill crosses each threshold.
Budgets email directly (no SNS topic). **Each address must confirm its
subscription**: AWS sends a confirmation email on first deploy — click
confirm or alerts never arrive. Unconfirmed addresses stay pending and
silent.

## Docs

- `docs/QUICKSTART.md` — first install and first project, step by step.
- `docs/ARCHITECTURE.md` — accounts, GitOps loop, trust model.
- `docs/RECOVERY.md` — interrupted runs, failed stacks, wrong account, closures.
