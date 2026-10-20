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

Human access (Identity Center groups/permission sets) and machine roles (pipeline/deploy roles) are strictly separate; prod deploys only via approved pipelines. Identity Center permission sets are management-owned permission set resources: the `OrganizationAdmin` set is created and owned by the management account (deployed as the ownership stage of the topology) and delegated org-infra consumes the owned ARNs for its assignments — delegated administration never re-materializes member-side set resources. Management deployment roles start trusting the management account and are narrowed to the exact org-infra build role after the pipeline exists. Project DNS is managed entirely by project CDK in project accounts. The images account trusts exactly the pipeline/member roles of each project for its ECR repos and shares AMIs with project env accounts per `images.amiShares` (unencrypted AMIs only — encrypted snapshots cannot cross accounts without KMS grants). Account initialization CDK-bootstraps every enabled region (the home region plus each project env's `deployRegions`); the baseline stack itself deploys once, in the home region. The baseline SCP denies member self-leave/self-close; `FullAWSAccess` stays attached. When the baseline is adopted from an AWS-managed policy, tiered S3/GPU denies are skipped with a warning (adopt mode owns the baseline only), and the adopted content is verified to deny leave/self-close before any topology change.

## Deployment selection and concurrency

The deployment manifest separates active targets from retained native inventory and records account, region, stack and explicit lifecycle action. Account-only projects (`repository:false`) and projects with no enabled/discovered environments receive no application source/read-role/pipeline targets. Identity-disabled fresh installs receive no identity targets. Billing and regional toolkit initialization are explicit targets, not inferred from output counts.

The organization pipeline is V2 with QUEUED execution, so its own mutation executions run in order. Validate and Deploy consume the same SourceOutput revision with a separate manual approval stage; their CodeBuild projects explicitly use CodePipeline source/artifacts. This is not a distributed lock: operators must exclude concurrent bootstrap, phase-2, retirement or other manual mutations. CloudFormation still serializes only one stack at a time, and failed multi-stack work is partially applied rather than one organization-wide transaction.
## Cost discipline

Pipeline execution trusts exact CodeBuild roles, not CodePipeline service roles: the organization deploy build assumes `OrgForgeDeploymentRole` directly; project builds assume their member deploy role, which uses only that account's CDK bootstrap roles for deployment. Cross-account source actions need artifact bucket policies and KMS key permissions on both sides. The management account still has no CDKToolkit.

`deny-unencrypted-s3-uploads` is explicitly opt-in via `security.extraScps`, not a default encryption control. The GPU deny remains independently opt-in. Do not enable the S3 header deny until canary tests establish compatibility with AWS service writers.

Small by default: no NAT gateways, VPC endpoints, databases, compute, Config, GuardDuty, Security Hub, or CloudTrail unless you opt in. This repo creates no Route 53 zones unless `dns.createHostedZone` is set; project zones live and bill in project accounts.
