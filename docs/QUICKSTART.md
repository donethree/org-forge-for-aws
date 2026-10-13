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

```bash
aws sts get-caller-identity --profile management
pnpm org-forge:preflight -- --profile management
pnpm org-forge:bootstrap -- --profile management
```

Preflight is read-only. Bootstrap is resumable — re-run it after any interruption; it discovers completed phases instead of duplicating accounts, repos, or pipelines. It prints account IDs, the repo URL, the pipeline name, and remaining manual items.

## 5. First project

```bash
cp config/projects/example.project.ts config/projects/payments.project.ts
# edit key, repository, environments (beta/prod/sandbox), approvals
```

Import it in `organization.config.ts` (`projects: [payments]`), then `pnpm config:check` and push to the `organization` repo's tracking branch. The pipeline creates the OU and accounts, bootstraps them, then provisions repo access, ECR namespace, assignments, and the project pipeline. Manage the project's DNS in project CDK (zones live in the project accounts); after the project zone exists, point the registrar nameservers at it. Publish containers with `docker push` to `org-forge/<key>` in the images account (works from pipeline builds and member deploys; pulls are fenced to the same project's accounts). Consume shared AMIs by launching them in member accounts; publish a new AMI version by adding its ID to `images.amiShares` and pushing config. The sync is declarative over the whole images account: launch or snapshot grants made outside config are revoked on the next run, and retrying a failed sync converges (re-run to finish partial application). Watch the pipeline; verify with the readiness output.
