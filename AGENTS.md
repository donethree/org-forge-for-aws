# AGENTS.md — Repository Rules & AWS Guardrails

Read this file first. It tells an AI coding tool (Codex, Claude Code, Cursor and
others) what this repo is, where every document lives, which rules must never be
broken, and how to find facts about a deployed environment.

Keep file paths, commands and identifiers exactly as written here. Answer the
human in their own language.

## 1. Repository Overview & Stack

- **What it is:** `org-forge-for-aws` is a template repository that bootstraps a
  best-practice AWS Organization (management, org-infra, source, optional DNS and
  project accounts, OUs, Identity Center access, CodeCommit repositories,
  CodePipeline V2 pipelines) and manages it via GitOps: configuration changes are
  pushed to the organization's CodeCommit repository and deployed by
  `OrgForgeOrganizationPipeline` in the org-infra account.
- **Stack:** TypeScript (ESM, `type: module`), Node >= 22 (use a current 22.x
  patch release), pnpm 11.10.0, AWS CDK v2 (`aws-cdk-lib`), AWS SDK for JS v3,
  Zod for configuration validation, Vitest for tests.
- **Key paths:**
  - `config/organization.config.ts` — hand-written organization configuration
    (never commit real IDs; the committed `organization.config.example.ts` has
    placeholders only).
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
  pnpm config:check
  ```
- **Finding facts in a deployed account:**
  ```bash
  P=<profile>; R=<home-region>

  # Which stacks are installed
  aws --profile $P --region $R cloudformation list-stacks \
    --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE \
    --query "StackSummaries[?starts_with(StackName,'OrgForge')].StackName"

  # Platform outputs, including the org-infra and source account IDs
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
  - Sync from the starter repository (`org-forge-for-aws`) — merge only, never
    rebase published commits, never force-push:
    ```bash
    git fetch origin
    git pull --no-rebase origin main
    ```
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
    `git push codecommit`. Project repos in source use their actual repository
    name and `<key>-source-author` / beta/prod environment Author profile, or an
    assigned source developer SSO profile, not diagnostics or SourceDeploy.
    Renew the appropriate upstream SSO session when expired. See
    `docs/GIT_ACCESS.md` for clone, existing-origin, Python/PATH and pushurl steps.
    Bootstrap's internal HTTPS seed/authentication remains unchanged: do not
    convert its remote before finish-bootstrap, or assume bootstrap accepts GRC.
  - Never rename or overwrite AWS-managed values in
    `config/organization.generated.ts` while resolving conflicts; generated
    values always win.
