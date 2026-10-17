# F[ORG]E — Quickstart — first install and first project

Placeholders below (`example.com`, `example-org`) must all be replaced with your own values.

## 1. Instantiate and configure

```bash
# Use this template on GitHub (one repo per AWS organization), clone, enter it.
pnpm install
cp config/organization.config.example.ts config/organization.config.ts
```

Edit `config/organization.config.ts`: `organizationName`, `homeRegion` (single org-infra region), `accountEmail` (domain + prefix your mail provider delivers to), `billing.alertEmails` (required — budget alerts go here), foundation names, identity groups, `dns.parentDomains` (domains held for registration; `createHostedZone` stays false unless you want a bare parent zone in the `dns` account), `security`, and `projects: []` for now.

## 2. Static check

```bash
pnpm config:check
```

Fix whatever it reports (duplicate names/emails, prod without approval).

## 3. Manual console prerequisites

Complete every item in `README.md` under "Manual steps": root MFA, Organizations with ALL features, deliverable emails, Identity Center organization instance, registrar steps.

## 4. Dry run, then bootstrap

When identity management is enabled, an IAM Identity Center organization instance must exist in the home region; absence is a preflight failure. Approval actions are assigned on org-infra: the ReleaseApprovers group carries `AWSCodePipelineApproverAccess` in the org-infra account, where the organization pipeline lives, so approve the first organization pipeline execution with those credentials — pipeline inspection and handoff use credentials for that account, not management credentials. Preflight always reads the configured home region (clients are pinned to it), regardless of your shell's `AWS_REGION`.

```bash
aws sts get-caller-identity --profile management
pnpm org-forge:preflight -- --profile management
pnpm org-forge:bootstrap -- --profile management
```

Preflight is read-only. Bootstrap is resumable — re-run it after any interruption; it discovers completed phases instead of duplicating accounts, repos, or pipelines. It prints account IDs, the repo URL, the pipeline name, and remaining manual items.

## 5. First project

Project build contract: a pnpm-compatible CDK application with `cdk.json`, a local `aws-cdk` v2 dev dependency, and preferably a committed `pnpm-lock.yaml`. CodeBuild uses Node 22 and pnpm 11.10.0, installs with a frozen lockfile when present, then runs local `cdk synth` and `cdk deploy`. A broken existing lockfile is an error, not grounds for an unlocked reinstall. Without a lockfile the install is not reproducible; commit one before production use. The modern CDK bootstrap execution role controls deployment permissions (the default bootstrap policy is administrative within the target account).

CODE_ZIP source artifacts have no Git history. The rename gate warns and skips in those builds; it is not a durable last-applied-state guard. Treat account identity changes as manual migrations until that limitation is addressed.

```bash
cp config/projects/example.project.ts config/projects/payments.project.ts
# edit key, repository, environments (beta/prod/sandbox), approvals
```

Import it in `organization.config.ts` (`projects: [payments]`), then `pnpm config:check` and push to the `organization` repo's tracking branch. The pipeline creates the OU and accounts, bootstraps them, then provisions repo access, ECR namespace, assignments, and the project pipeline. Manage the project's DNS in project CDK (zones live in the project accounts); after the project zone exists, point the registrar nameservers at it. Publish containers with `docker push` to `org-forge/<key>` in the images account (works from pipeline builds and member deploys; pulls are fenced to the same project's accounts). Consume shared AMIs by launching them in member accounts; publish a new AMI version by adding its ID to `images.amiShares` and pushing config. The sync is declarative over the whole images account: launch or snapshot grants made outside config are revoked on the next run, and retrying a failed sync converges (re-run to finish partial application). Watch the pipeline; verify with the readiness output.
