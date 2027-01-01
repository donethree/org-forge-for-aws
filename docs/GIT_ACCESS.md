# Git access

Use the [organization repository](#organization-repository) in **org-infra** to
change organization configuration deployed by **OrgForgeOrganizationPipeline**.
Project teams manage their own repositories and delivery.

[Organization account access](ORG_ACCOUNT_ACCESS.md) covers CLI/SSO profile setup. This guide assumes
AWS CLI v2 and Git are installed and the chosen profiles already work. CLI login
does not switch your browser's account. Verify the account and role separately
for CLI and console work. Diagnostics profiles grant neither Git access nor
pipeline approval; never use management credentials to run project code.

## One-time local Git setup

Install [git-remote-codecommit](https://github.com/aws/git-remote-codecommit) using
a supported Python and pip:

```bash
pip install git-remote-codecommit
command -v git-remote-codecommit
```

Git must find `git-remote-codecommit` on `PATH`, including in any IDE terminal.
If pip reports an externally managed Python, use an isolated environment rather
than `sudo pip` or overriding system-Python protections:

```bash
python3 -m venv "$HOME/.venvs/codecommit"
"$HOME/.venvs/codecommit/bin/python" -m pip install git-remote-codecommit
export PATH="$HOME/.venvs/codecommit/bin:$PATH"
```

Keep that PATH entry in your shell configuration for future terminals. This is a
local Git tool, not a pnpm dependency or an AWS infrastructure change.

Set the actual repository/home region for the one-time URL setup below:

```bash
export HOME_REGION='<home-region>'
```

Use `codecommit::<region>://<profile>@<repository-name>`. For example,
`codecommit::us-west-2://org-infra-admin@organization`. The shorter
`codecommit://<profile>@<repository-name>` uses the profile's configured region;
this guide keeps the region explicit. URLs contain a **profile name**, not a
password, token, account ID or HTTPS endpoint. The profile selects the account.

| Repository | Account | Git profile |
| --- | --- | --- |
| `organization` | org-infra | `org-infra-admin` (administrative) |

Configure the profiles first using [organization setup](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup). Operator
role profiles use the upstream `management` SSO session: renew it with
`aws sso login --profile management --use-device-code --no-browser`, not `aws sso login` against the downstream
administrator role profile.
GRC resolves the configured profile and obtains
temporary credentials; it does not grant permissions. Do not export access keys
or create static Git passwords. Diagnostics profiles cannot push.

Open the login URL in the browser profile for that intended user. Administrator
setup (`pnpm profiles setup --org`) and diagnostics setup
(`pnpm profiles setup --org-debug`) are separate; diagnostics login is not needed
to configure administrator Git access. Project setup remains `--project <key>`.

Once the URL is stored, Git needs no repeated profile, region or AWS credential
helper arguments, and `HOME_REGION` is not needed for ordinary Git operations.
Unrelated HTTPS credential-helper settings can stay; there is no global helper
configuration to replace. Keep the selected Python tool available on PATH and
renew the upstream SSO session when expired. Never paste credentials, SSO caches
or sensitive pipeline output into Git or support messages.

**Bootstrap exception:** complete installation, including
[Finish bootstrap](GETTING_STARTED.md#finish-bootstrap), before converting its
`codecommit` remote. Bootstrap still expects/seeds its original HTTPS URL using
its internal authentication; it does not accept a GRC remote as that seed URL.
Routine GitOps below uses GRC without changing bootstrap code or AWS resources.

### Existing remote checks

Before changing a URL, inspect `git remote -v`, all fetch/push URLs and rewrites:

```bash
git config --show-origin --get-regexp 'url\..*\.(insteadof|pushinsteadof)'
```

No matching settings can return exit 1; that is normal. Do not overwrite an
unrelated remote, multiple destinations or an unexplained rewrite. A separate
`remote.<name>.pushurl` overrides the fetch URL for pushes: `git remote set-url`
alone does **not** update it. If exactly one explicit push URL exists and is the
same intended repository, update it too with
`git remote set-url --push <name> "<same-GRC-URL>"`.
Recheck **every** effective push URL; never enable a starter
remote whose push URL is intentionally `disabled`.

## Organization repository

### 1. Verify access and identify your checkout

Use the authorized [org-infra-admin profile](ORG_ACCOUNT_ACCESS.md#choose-the-access-path-for-your-task)
or an appropriately authorized org-infra SSO profile, substituting its name in
all commands. An organization approver can approve without having Git write
access; these are separate permissions.

```bash
aws sts get-caller-identity --profile org-infra-admin --region "$HOME_REGION" --no-cli-pager
```

Check org-infra's account ID and your expected administrator role. In the AWS
console, select **org-infra → CodeCommit → organization** in the home region.
Verify the installed repository, then form its profile-qualified GRC URL:

```bash
aws codecommit get-repository \
  --repository-name organization \
  --profile org-infra-admin --region "$HOME_REGION" \
  --query 'repositoryMetadata.repositoryName' --output text --no-cli-pager
ORGANIZATION_URL="codecommit::${HOME_REGION}://org-infra-admin@organization"
```

Stop if the lookup fails, returns an empty value or `None`, or selects the wrong
account/repository. Check the URL before using it. GRC URLs select a profile,
not an account ID, so the verified caller matters.

Choose your existing checkout layout; **do not clone again if you already have
the intended organization checkout**:

| Checkout | Organization remote | Starter remote |
| --- | --- | --- |
| New clone below | `codecommit` is CodeCommit; keep its push URL enabled | Optional separate `starter` remote, pushes disabled |
| Existing organization clone | `origin` may be CodeCommit; keep its push URL enabled | Optional separate `starter` remote, pushes disabled |
| Original bootstrap checkout cloned from GitHub | `codecommit` is the organization repository | `origin` is the starter; its push URL stays `disabled` |

Do not replace either remote blindly. If the checkout has a different layout,
inspect it and choose the actual organization remote explicitly.

### 2. Clone, or open the existing checkout

For a **new** clone only:

```bash
git clone --origin codecommit "$ORGANIZATION_URL" org-forge-organization
cd org-forge-organization
```

For an existing checkout, open that directory instead. Set `ORG_REMOTE` to the
organization remote from the table. The examples use `codecommit` for both the
new clone and the original bootstrap checkout. If an existing organization clone
uses `origin` for CodeCommit, use `ORG_REMOTE=origin` throughout; or, only after
verifying it and that no `codecommit` remote exists, rename that remote with
`git remote rename origin codecommit`. Never rename the starter's `origin`.

```bash
ORG_REMOTE=codecommit
git status --short --branch
git remote -v
git remote get-url --all "$ORG_REMOTE"
git remote get-url --push --all "$ORG_REMOTE"
git config --show-origin --get-regexp 'url\..*\.(insteadof|pushinsteadof)'
```

After verifying the existing destination, convert it once (no clone is needed):

```bash
git remote set-url "$ORG_REMOTE" "$ORGANIZATION_URL"
git remote get-url --all "$ORG_REMOTE"
git remote get-url --push --all "$ORG_REMOTE"
```

For a `codecommit` remote in `us-west-2`, the URL-setting command is simply:

```bash
git remote set-url codecommit codecommit::us-west-2://org-infra-admin@organization
```

Use your actual region. Follow [existing remote checks](#existing-remote-checks)
for any explicit push URL or rewrite; update a verified single push URL too if
present. Do not disable the organization clone's `origin` push URL just because
the starter's `origin` pushes are disabled.

### 3. Pull the organization's latest changes

Start with a clean working tree on your intended local `main` branch. If there
are uncommitted changes or an unfinished merge/rebase, stop and preserve/review
that work before continuing. Do not reset or discard it.

```bash
git config --local pull.rebase false
git fetch --no-tags "$ORG_REMOTE"
git pull --no-rebase "$ORG_REMOTE" main
```

If this conflicts, stop before editing or pushing. Resolve against the correct
organization history, preserving generated configuration's **AWS-managed values**.
Never overwrite `config/organization.generated.ts` with starter placeholders or
blindly choose all of “ours” or “theirs”; the latest valid organization snapshot
may contain additional ownership/checkpoint information. See
[Recovery](RECOVERY.md) for installation-state problems.

### 4. Change, validate, commit and push

In a new organization clone, install dependencies once, if needed:

```bash
pnpm install --frozen-lockfile
```

Edit **your organization's** `config/organization.config.ts`, not the starter's
example. For a first change, a budget threshold is a simple option; review the
[budget contact limitation](ARCHITECTURE.md#operational-constraints) before
changing recipients. Add imported configuration source files deliberately if
your change needs them; never hand-edit generated AWS identifiers.

```bash
pnpm config:check
pnpm exec tsc --noEmit
git diff --check
git diff -- config/organization.config.ts
git add config/organization.config.ts
git diff --cached
git commit -m "Update organization configuration"
git remote get-url --all "$ORG_REMOTE"
git remote get-url --push --all "$ORG_REMOTE"
```

Stop on a failed validation or unexpected staged file/destination. Review for
secrets and unrelated changes, then push normally:

```bash
git push --set-upstream "$ORG_REMOTE" HEAD:refs/heads/main
```

This first push sets the upstream for your local `main`. With the `codecommit`
remote configured and while on `main`, subsequent commands are just:

```bash
git fetch codecommit
git pull --no-rebase codecommit
git push codecommit
```

If retaining `origin` as the organization remote, substitute `origin` here. These
commands still require a valid upstream SSO session and Git write authorization.

A rejected non-fast-forward push means someone or the pipeline advanced the
remote. Fetch/pull using that remote, merge without rebasing, revalidate and
review before trying again. Never force-push. Never rebase published commits.

After the final **successful push**, record the full commit ID you published:

```bash
ORGANIZATION_COMMIT="$(git rev-parse HEAD)"
git rev-parse HEAD
```

Do this again after any rejection/recovery/retry: a merge may have changed HEAD,
so an earlier saved ID can be stale. Do not make another local commit between
the successful push and recording its revision. A successful push publishes code;
it is **not deployment success**. A change to `main` should trigger the
organization pipeline; match it against this final `ORGANIZATION_COMMIT` rather
than assuming the newest visible execution is yours.

### 5. Access, review and approve the organization pipeline

For **initial installation**, use the source revision and execution ID named by
bootstrap instead of creating a new commit. In your unchanged original checkout,
`git rev-parse HEAD` shows the seeded revision, including a generated-file commit
if bootstrap made one. For routine GitOps, use the full commit you just pushed.

In the console, select **org-infra**, your home region, then
**CodePipeline → OrgForgeOrganizationPipeline → Executions**. Use an authorized
org-infra administrator or the assigned **ReleaseApprover** permission set.
The platform's ReleaseApprover covers **only the organization pipeline**, not
application pipelines. Do not select a diagnostics role to approve.

After diagnostics enrollment and `pnpm profiles setup --org-debug`, inspect without
choosing a profile, starting or approving an execution:

```bash
pnpm pipeline status --org
```

Match the **full source revision** to your intended commit, then copy its actual
execution ID. Do not approve a different or superseding execution to get past a
pause. Inspect the exact one:

```bash
PIPELINE_EXECUTION_ID='<matching-organization-execution-id>'
pnpm pipeline status --org --execution "$PIPELINE_EXECUTION_ID"
pnpm pipeline logs --org --execution "$PIPELINE_EXECUTION_ID"
```

These commands automatically use `org-infra-debug`, with `management-debug` for
native discovery. Before initial diagnostics enablement, use the authorized
administrator console to inspect/approve the bootstrap-named execution instead.
The helpers do not grant approval or use administrator credentials as a fallback.

1. Open that execution in the console and check **Revisions**, the configuration
   changes and any linked change details against the intended commit.
2. When pending, open **Foundation → ApproveFoundation → Review**.
3. Review the requested foundation changes. Choose **Approve → Submit** only if
   authorized and satisfied; otherwise reject or leave it pending for review.
4. Review any other pending manual action on that **same execution** separately;
   one approval is not blanket authorization for every stage.
5. Wait for the **entire execution to show Succeeded**, including **Reconcile**.
   Approval starts further changes; it does not prove they finished.

Do not choose **Release change**, manually start a duplicate execution or rerun
bootstrap to get around a pending approval. If no matching execution appears,
or the expected action fails/is superseded, investigate source/revision and
pipeline state using [Recovery](RECOVERY.md); do not approve a different commit.
If there is no pending approval, check whether it already ran, failed or expired.
An unanswered manual approval expires after seven days.

After the **first** named execution succeeds, return to
[Finish bootstrap](GETTING_STARTED.md#finish-bootstrap) with unchanged source.
For **routine GitOps changes, do not rerun bootstrap afterward**.

### 6. Bring in starter improvements without rewriting history

Use this maintenance workflow before making further configuration changes.
First complete [the organization pull](#3-pull-the-organizations-latest-changes)
and verify a clean working tree. Leave the organization remote intact.

- In a fresh CodeCommit clone, use a separate `starter` remote pointing to the
  intended `org-forge-for-aws` GitHub repository. Inspect existing remotes first;
  only if it is absent, add it with `git remote add starter <starter-fetch-url>`
  and disable **that starter remote's** pushes with
  `git remote set-url --push starter disabled`. Use `STARTER_REMOTE=starter`.
- In the original bootstrap checkout, `origin` already points to the starter;
  keep its push URL disabled and use `STARTER_REMOTE=origin`. Keep
  `ORG_REMOTE=codecommit` for all organization operations.

Set the variable for your layout, then fetch and review the incoming commits:

```bash
STARTER_REMOTE=starter
git remote get-url --all "$STARTER_REMOTE"
git remote get-url --push --all "$STARTER_REMOTE"
git fetch "$STARTER_REMOTE"
git log --oneline "HEAD..${STARTER_REMOTE}/main"
BEFORE_STARTER="$(git rev-parse HEAD)"
git merge --no-ff --no-commit "${STARTER_REMOTE}/main"
```

For the bootstrap checkout, change the first line to `STARTER_REMOTE=origin`
before running it. The merge pauses before committing even when there are no
conflicts. The starter no longer tracks `config/organization.config.ts`, but
your organization must keep and commit its own file for the pipeline. When
merging that removal for the first time, Git may report a modify/delete conflict
or stage a deletion without a conflict. If either happens, restore just your
pre-merge copy to the index and working tree:

```bash
git restore --source="$BEFORE_STARTER" --staged --worktree -- config/organization.config.ts
```

Stop and inspect any other conflicts. In particular, preserve generated
AWS-managed values; do not replace an uncertain generated snapshot wholesale.
Review the proposed merge against your pre-merge revision and validate:

```bash
git diff "$BEFORE_STARTER" -- config/organization.config.ts config/organization.generated.ts
pnpm install --frozen-lockfile
pnpm config:check
pnpm exec tsc --noEmit
git diff --cached --check
git diff --check
```

If a merge is still in progress and validation passes, finish it with
`git commit --no-edit`. Then review the unpublished history:

```bash
git log --oneline "${ORG_REMOTE}/main..HEAD"
git diff --stat "${ORG_REMOTE}/main..HEAD"
```

For an ordinary source update, the organization configuration diff should be
empty. Review example and schema changes separately before deciding whether to
edit your own config. Review **all** unpublished
commits, not just the latest starter commit. Then use the organization push
command above, record the final full commit ID and follow its pipeline through
approval and Reconcile. Do not push to the starter or recreate the pipeline.
