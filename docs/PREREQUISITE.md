# Prerequisites

Prepare your AWS management account and local tools before following
[Getting started](GETTING_STARTED.md). You only need to do this preparation once.

This guide uses `us-west-2` as the home region and `management` as the local AWS
profile name. If you choose another supported region or profile name, use it
consistently throughout both guides.

## 1. Choose and secure your management account

Use a dedicated AWS account for organization administration, not application
workloads. A standalone account becomes the **management account** when you
create an AWS organization from it; there is no separate account conversion.

Before continuing:

- Enable **root MFA**, verify the root email address and secure your recovery details.
- Review the account's billing and alternate contacts.
- Do not create root access keys. Use root only for the initial console setup if
  you do not yet have an administrator, then switch to a non-root administrator.
- Keep management credentials out of Git repositories, application code and
  pipeline configuration. The CLI setup below uses temporary SSO credentials.

F[ORG]E creates new member accounts. It does not import existing accounts or
migrate workloads. If your management account already owns an organization,
review its existing OUs, policies and delegated administrators before proceeding:
root-level policies can affect existing member accounts. Prefer a dedicated new
organization for your first installation.

## 2. Create the AWS organization and enable SCPs

In the management account's **AWS Organizations** console:

1. Choose **Create an organization** and use **ALL features**. If an organization
   already exists, confirm that it has ALL features rather than consolidated
   billing only.
2. Open the organization root and verify that **Service control policies** are
   enabled. Enable this policy type if necessary, and wait until
   `SERVICE_CONTROL_POLICY` reports **ENABLED**.
3. Check the account quota and account-creation limits. A foundation-only install
   creates **two new member accounts**: org-infra and source. Each enabled project
   environment and the optional DNS account needs another account.

ALL features makes SCPs available; it does not by itself mean SCPs are enabled
on the root. Preflight checks this but does not enable them for you.

See [AWS organization creation](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_org_create.html)
and [enabling a policy type](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_enable-disable.html).

**Alternative:** bootstrap can create an absent organization with its explicit
`--create-organization` option. It does not upgrade a billing-only organization
or adopt existing accounts. Manual creation is the simplest path for this guide,
especially when you also need to set up Identity Center. An organization created
by bootstrap is not rolled back if a later setup step fails.

## 3. Choose your region and prepare account emails

Choose a **default-enabled home region** that supports CodeCommit, CodePipeline,
CodeBuild and your Identity Center setup. The examples use `us-west-2`. Check
service availability for your accounts; configuration validation does not enable
opt-in regions or guarantee that every service is available.

Prepare unique, working email addresses that are not already used by AWS accounts:

- With `localPartPrefix: 'aws'` and your email domain, the foundation addresses
  become `aws+org-infra@YOUR_EMAIL_DOMAIN` and `aws+source@YOUR_EMAIL_DOMAIN`.
- The optional DNS account uses the corresponding `aws+dns` address.
- Project account addresses are entered explicitly in the configuration.

Test your inbox's **plus-address** delivery before creating accounts. Keep access
to all these inboxes for account recovery and AWS notifications.

Choose a working billing inbox too. `billing.alertEmails` supports at most ten
unique recipients. Budget notifications are delivered directly by email; verify
receipt after installation. Plan a reviewed migration before changing an existing
budget's recipients, because that update can require a replacement and fail.

## 4. Enable IAM Identity Center

The default configuration uses IAM Identity Center's built-in directory. In the
management account, open **IAM Identity Center** in your chosen home region:

1. Enable an **organization instance**, not an account instance.
2. Under **Instance configuration**, choose **Single-Region instance** and keep
   the default **AWS owned key** encryption. Multi-Region instances use
   customer-managed KMS keys and incur additional key charges.
3. Keep the built-in identity directory. This template supports its predefined
   three groups and six permission sets, not external identity-provider mappings.
4. Leave F[ORG]E's managed groups and permission sets for the installation to
   create. You will add people to the groups afterward.

The separate bootstrap administrator described next gives you access before
those managed groups exist. Do not manually delegate Identity Center to a
different account; bootstrap configures delegation to org-infra.

See [Identity Center instance options](https://docs.aws.amazon.com/singlesignon/latest/userguide/organization-instances-identity-center.html#instance-configuration-options).

**If you do not want Identity Center:** set `identity.enabled: false` when
configuring F[ORG]E and use an existing authorized non-root management
administrator profile. You still need an administrator/approver access path;
F[ORG]E will not create directory groups or account assignments in that mode.

## 5. Create the management profile

### Create your bootstrap administrator

Using your initial administrator console session in the management account:

1. In Identity Center, create your user. Complete the email invitation, password
   and MFA setup.
2. Under **Permission sets**, create **`BootstrapAdministrator`** using the
   AWS-managed **AdministratorAccess** policy. Keep this separate from F[ORG]E's
   managed permission sets.
3. Under **AWS accounts**, select the **management account**, choose **Assign
   users or groups**, and assign your user `BootstrapAdministrator`. Wait for
   provisioning to finish.
4. Save your **AWS access portal URL** and the **Identity Center region** from
   the dashboard. You will use them in the CLI setup.

For console access afterward, sign in through the access portal and select
**management → BootstrapAdministrator**. You no longer need root for installation.

### Install local tools

Install a current patched **Node 22** release (at least **22.13**),
**pnpm 11.10.0**, **Git** and **AWS CLI v2**:

- [Node.js downloads](https://nodejs.org/en/download)
- [pnpm installation](https://pnpm.io/installation)
- [Git downloads](https://git-scm.com/downloads)
- [AWS CLI installation](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)

Check that your terminal can find them:

```bash
node --version
pnpm --version
git --version
aws --version
```

For routine repository work **after installation**, also install Python/pip and
`git-remote-codecommit` using the [one-time Git setup](GIT_ACCESS.md#one-time-local-git-setup).
This enables profile-qualified `codecommit://` URLs and ordinary Git push/pull;
it is not an additional bootstrap runtime dependency. No static Git credentials
or account/permission changes are needed.

### Connect the CLI to Identity Center

On your computer, run:

```bash
aws configure sso --profile management \
  --use-device-code --no-browser
```

Use these wizard settings:

| Prompt | Value |
| --- | --- |
| SSO session name | `management-sso` |
| SSO start URL | Your AWS access portal URL |
| SSO region | The region where you enabled Identity Center |
| SSO registration scopes | `sso:account:access` |
| AWS account | Your management account ID |
| IAM role | `BootstrapAdministrator` |
| Default client region | Your home region, such as `us-west-2` |
| Output format | `json` |

Open the printed verification URL in your management administrator's browser
profile or a fresh private window; sign in as that user and select
**management → BootstrapAdministrator**. The default browser is not opened.
The wizard saves
the profile in `~/.aws/config`. Log in and check the selected account:

```bash
aws sso login --profile management --use-device-code --no-browser
aws sts get-caller-identity --profile management --region us-west-2 --no-cli-pager
```

The returned `Account` must be your intended management account ID. Renew an
expired session with `aws sso login --profile management --use-device-code --no-browser`; do not copy temporary
credentials into files or create long-lived keys for this setup.

Keep this prerequisite profile/session after bootstrap. Later,
`pnpm profiles setup --org` reuses `management` and `management-sso`, preserving
`BootstrapAdministrator`; it does not replace that permission set with
`OrganizationAdmin` or create a conflicting administrator login. If you already
deliberately use an authorized `OrganizationAdmin` selection, setup preserves it
too. Diagnostics is a separate user/session configured only with
`pnpm profiles setup --org-debug` after deployment/enrollment; it does not modify
this bootstrap administrator. See [organization account setup](ORG_ACCOUNT_ACCESS.md#foundation-account-cli-setup).

If you already have an authorized non-root administrator profile, you can reuse
it instead. Substitute its name wherever the walkthrough uses `management`.

See the [AWS administrator setup walkthrough](https://docs.aws.amazon.com/singlesignon/latest/userguide/get-started-assign-account-access-admin-user.html)
and [CLI SSO guide](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sso.html).

## Before you continue

You should now have secured root access, an ALL-features organization with SCPs
enabled, suitable account quotas and inboxes, a supported home region, local
tools and a working non-root `management` profile. If using Identity Center, its
organization instance should be ready too.

Installation creates real accounts and billable resources. Builds, pipelines,
storage and optional DNS zones incur charges. Removing your checkout or
configuration does not close accounts or stop billing.

Continue with **[Getting started](GETTING_STARTED.md#1-clone-and-install)**.
