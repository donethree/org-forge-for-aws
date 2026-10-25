# F[ORG]E — Architecture

## Account map and native authority

- **Management**: toolkit/asset-free CloudFormation-owned OUs, accounts, policies,
  budgets and management-owned permission set resources. No workload buckets,
  Lambdas, pipelines or CDKToolkit.
- **org-infra**: organization/project pipelines, CodeBuild, artifact S3/KMS,
  delegated Identity Center resources and member initialization.
- **source**: organization/application CodeCommit repositories and exact-role-fenced
  Git read roles; EventBridge forwards pushes to org-infra.
- **dns**: optional retained bare parent zones (`createHostedZone`); project CDK
  owns project zones and registrar changes remain manual.
- **images**: retained immutable ECR repositories plus ownership-tagged AMI sharing.
- **Project accounts**: beta/prod/named sandbox application stacks. Home-region
  member baselines and CDKToolkit in every enabled region support deployment.

CloudFormation is the durable ownership authority, including inactive resources.
The implicit root OrgForgeBootstrapStack records original account identities,
child/target coordinates and pending/owned/deleting execution intent. Every
checkpoint changes an actual Applications OU revision tag; metadata-only updates
are not assumed durable. Native resources, physical IDs, outputs, installation
tags and stack health must agree. There is no separate application-state backend,
state bucket, DynamoDB table or aggregate last-success checkpoint. Pipeline
artifact buckets/keys are ordinary artifact storage, not an application-state API.

Generated config and temporary live context are disposable discovery projections.
CODE_ZIP has no Git history and needs none for ownership. Missing/foreign owned
stacks and conflicting writers fail closed; source IDs never authorize adoption.

## GitOps and lifecycle

Source → Validate → Approval → Deploy consumes one SourceOutput revision.
Validate checks config and a bootstrap/control-plane synth. Deploy reloads native
ownership, reconciles management topology, decodes owned identity ARNs, then
applies dependency-ordered target actions with per-stack checkpoints. CodeBuild
source/artifacts are explicitly CODEPIPELINE. Service readers check actual target
account and region, not output counts. Bootstrap journals toolkits and source,
seeds exact HEAD to remote main, then deploys the organization pipeline and narrows
management trust. Pipeline runs never commit generated files.

Identity-disabled fresh installs create no identity resources. Disabling after
use deletes/waits only the two assignment-only stacks; original reusable groups
and permission sets remain owned for reenable. OrganizationAdmin is the
management-owned permission set; delegated org-infra consumes the owned ARNs and
owns only member-only sets. Assignment IDs derive from stable tuples.

`repository:false` and projects without enabled/discovered environments get no app
source/read role/pipeline. Removing or disabling a used target fences automation:
rules disabled, all inbound non-source stages disabled, automation trust/policies
denied, old ECR grants removed. Retained repositories/buckets/keys/zones and
original account inventory remain owned, not orphaned. Relevant running app
executions block these transitions. Reenable restores owned resources rather
than recreating retained physical names. Closure is explicit retirement only.

## Trust, concurrency and evidence

Initial management trust is canonical bootstrap trust. Existing narrowed trust
is preserved on reruns; final handoff uses org-infra account principal plus exact
OrgForgeDeployBuildRole PrincipalArn. Project baselines require explicit project
identity and exact build roles; foundation mode uses only the organization deploy
build role. Human Identity Center access and machine trust are separate.

Source and artifact policies use existing-account principals and exact role ARN
conditions. Artifact stores use full key ARNs; source identity policies use exact
kms:ResourceAliases, never RequestAlias. ECR admits exact project build/member
publishers and declared runtime pull role paths. Application CDK creates runtime
roles and caller-side ECR policies; repository admission is only the other side.

The organization pipeline is V2/QUEUED. This is not a distributed lock: exclude
concurrent manual bootstrap, phase-2, retirement and permission/tag writers.
Fingerprint checks catch some conflicts; multi-stack changes can be partially
applied and must recover from the native journal, not an assumed transaction.

Evidence layers are local contract tests, deployed read-only structural checks,
and separately authorized live acceptance. The CLI label
`control-plane structure verified` does not certify event delivery, KMS artifact transfer, project deploys,
runtime ECR push/pull or AMI launch/use. Its JSON always lists unverified acceptance.

## Cost discipline

No NAT, databases, compute, Config, GuardDuty, Security Hub or CloudTrail is
enabled here by default. Budgets email subscribers directly. Route 53, pipeline
execution, artifacts, KMS and ECR incur normal service charges. The optional S3
encryption-header deny is default-off: bucket-default encryption alone does not
satisfy it. Canary-test CDK assets and AWS service writers before enabling it.
