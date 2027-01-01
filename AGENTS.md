# AGENTS.md — Repository Rules & AWS Guardrails

Read this file first. It tells an AI coding tool (Codex, Claude Code, Cursor and
others) what this repo is, where every document lives, which rules must never be
broken, and how to find facts about a deployed environment.

Keep file paths, commands and identifiers exactly as written here. Answer the
human in their own language.

## 1. Repository Overview & Stack

- **What it is:** `org-forge-for-aws` is a template repository that bootstraps a
  best-practice AWS Organization (management, org-infra, optional DNS and project
  accounts, OUs and Identity Center access) and manages it via GitOps: configuration changes are
  pushed to the organization's CodeCommit repository and deployed by
  `OrgForgeOrganizationPipeline` in the org-infra account.
- **Stack:** TypeScript (ESM, `type: module`), Node >= 22 (use a current 22.x
  patch release), pnpm 11.10.0, AWS CDK v2 (`aws-cdk-lib`), AWS SDK for JS v3,
  Zod for configuration validation, Vitest for tests.
- **Key paths:**
  - `config/organization.config.ts` — hand-written config committed by each
    organization, not by this starter. Copy the committed
    `config/organization.config.example.ts`; do not hand-enter AWS-assigned
    foundation IDs.
  - `config/organization.generated.ts` — AWS-assigned identifiers captured from
    the live installation. Never hand-edit; never overwrite organization-generated
    values.
  - `lib/` — CDK stacks and orchestration (`lib/access`, `lib/bootstrap`,
    `lib/pipeline`, `lib/management`, `lib/inventory`, `lib/config`).
  - `bin/` — CLI entry points (`bootstrap.ts`, `preflight.ts`,
    `retire-account.ts`, `phase2.ts`).
  - `docs/PREREQUISITE.md`, `docs/GETTING_STARTED.md` — management-account preparation
    and the canonical installation walkthrough.
  - `docs/` — `ARCHITECTURE.md`, `RECOVERY.md`, `ORG_ACCOUNT_ACCESS.md`, `PROJECT_ACCOUNT_ACCESS.md`,
    `PIPELINE_READINESS.md`.
- **Naming:** every CloudFormation stack this tool creates is prefixed `OrgForge`
  (`OrgForgeBootstrapStack`, `OrgForgeFoundationStack`, `OrgForgeAccessStack`,
  `OrgForgeAccessOwnershipStack`, `OrgForgeAccessAssignmentsStack`,
  `OrgForgeAccessMemberAssignmentsStack`, `OrgForgePoliciesStack`,
  `OrgForgeBillingStack`). The pipeline is `OrgForgeOrganizationPipeline`.

## 2. Non-Negotiable AWS Boundaries (Read-Only Mode)

- **Strict Read-Only AWS CLI:** You may ONLY execute AWS CLI commands prefixed with `describe-`, `list-`, `get-`, or `head-` (e.g., `aws s3api list-buckets`, `aws cloudformation describe-stacks`).
- **Never Mutate Infrastructure:** NEVER run `cdk deploy`, `cdk destroy` or any mutating `aws` subcommands (`create-`, `update-`, `put-`, `delete-`, `invoke`, `send-command`).
- **Explicit Profiles & Regions:** Always pass `--profile <read-only-profile> --region <region>` explicitly. Never rely on default credentials or environment variables.
- **No Credential Requests:** Never ask for AWS access keys, session tokens, or `.env` files containing secrets.
- Never guess runtime facts.

## 3. Approved Local & Diagnostic Commands

Run these commands to validate code and inspect state safely:

- **Lint & Format:** No lint or formatter is configured. Typecheck instead:
  ```bash
  pnpm exec tsc --noEmit
  ```
- **Unit Tests:** must pass before finishing any task; do not point tests at
  staging/prod (tests are local-only and must never use real AWS credentials):
  ```bash
  pnpm test
  ```
- **Configuration validation (local, no AWS calls):**
  ```bash
  pnpm config:check --example   # starter checkout
  pnpm config:check             # organization checkout with its own config
  ```
- **Finding facts in a deployed account:**
  ```bash
  P=<profile>; R=<home-region>

  # Which stacks are installed
  aws --profile $P --region $R cloudformation list-stacks \
    --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
    --query "StackSummaries[?starts_with(StackName,'OrgForge')].StackName"

  # Platform outputs, including the org-infra account ID
  aws --profile $P --region $R cloudformation describe-stacks \
    --stack-name OrgForgeBootstrapStack --query "Stacks[0].Outputs"

  # Pipeline state (read-only)
  aws --profile $P --region $R codepipeline get-pipeline-state \
    --name OrgForgeOrganizationPipeline
  ```

## 4. Workflow & Git Conventions

- **Infra Changes:** never run `cdk deploy`; all changes must be pushed via
  pipeline. Configuration changes land in the organization's CodeCommit
  repository and deploy through `OrgForgeOrganizationPipeline`; humans approve
  executions.
- **Git:**
  - In a clone of this starter repository, disable accidental pushes to `origin`
    immediately after cloning; fetching and pulling still work:
    ```bash
    git remote set-url --push origin disabled
    git remote -v   # origin fetch URL intact, push shows "disabled"
    ```
  - Sync from the starter repository (`org-forge-for-aws`) using the merge
    workflow in `docs/GIT_ACCESS.md`. Preserve the organization's own config
    when merging the starter's one-time removal. Never rebase published commits
    or force-push.
  - For operator Git after bootstrap has fully finished, install
    `git-remote-codecommit` with `pip install git-remote-codecommit` and ensure
    its executable is on PATH. Configure the organization's verified remote once
    with its actual region and `org-infra-admin` profile. Inspect all effective
    fetch/push URLs first; an explicit push URL must be reviewed/updated too:
    ```bash
    git remote set-url codecommit "codecommit::<home-region>://org-infra-admin@organization"
    git fetch --no-tags codecommit
    git pull --no-rebase codecommit main
    git push --set-upstream codecommit HEAD:refs/heads/main
    ```
    With local `main` tracking `codecommit/main`, subsequent publication is just
    `git push codecommit`. Project teams manage their own repositories and delivery.
    Renew the appropriate upstream SSO session when expired. See
    `docs/GIT_ACCESS.md` for clone, existing-origin, Python/PATH and pushurl steps.
    Bootstrap's internal HTTPS seed/authentication remains unchanged: do not
    convert its remote before finish-bootstrap, or assume bootstrap accepts GRC.
  - Never rename or overwrite AWS-managed values in
    `config/organization.generated.ts` while resolving conflicts; generated
    values always win.
