# F[ORG]E — Architecture

## Account map

- **Management** (your original account): CloudFormation state only — OUs, accounts, SCPs, two deployment roles, the Identity Center instance. No pipelines, repos, buckets, or workloads. No CDK toolkit.
- **org-infra**: the automation account. Organization CodePipeline/CodeBuild, artifact S3/KMS, delegated Identity Center administration, project pipelines, account initialization.
- **source**: all CodeCommit repos (`organization` + apps) and Git access roles.
- **dns**: domain registration holder. No hosted zones by default; opt-in bare parent zones via `dns.createHostedZone`. Project zones live in project accounts under project CDK.
- **images**: per-project ECR namespaces (`org-forge/<project>`, immutable tags) with push fenced to that project's pipeline/member roles and pull fenced to its env accounts, plus AMI shares (`images.amiShares`) granting launch rights to project env accounts.
- **Project accounts** (`<project>-beta/prod/sandbox`): app stacks; DNS zones owned by project CDK.

## GitOps loop

Every commit to the `organization` repo's tracking branch runs: Source → Validate (checks + synth) → Approval → Deploy (`bin/phase2.ts`: stable gate → management topology → rediscover IDs → init accounts → member deploys → readiness verify). The management account is deployed via short-lived assumed roles; member accounts via `cdk deploy` with assumed envs. `organization.generated.ts` is rewritten from live AWS outputs on every run — never hand-edited.

## Trust model

Human access (Identity Center groups/permission sets) and machine roles (pipeline/deploy roles) are strictly separate; prod deploys only via approved pipelines. Management deployment roles start trusting the management account and are narrowed to the exact org-infra build role after the pipeline exists. Project DNS is managed entirely by project CDK in project accounts. The images account trusts exactly the pipeline/member roles of each project for its ECR repos and shares AMIs with project env accounts per `images.amiShares`. The baseline SCP denies member self-leave/self-close; `FullAWSAccess` stays attached. When the baseline is adopted from an AWS-managed policy, tiered S3/GPU denies are skipped with a warning (adopt mode owns the baseline only).
## Cost discipline

Small by default: no NAT gateways, VPC endpoints, databases, compute, Config, GuardDuty, Security Hub, or CloudTrail unless you opt in. This repo creates no Route 53 zones unless `dns.createHostedZone` is set; project zones live and bill in project accounts.
