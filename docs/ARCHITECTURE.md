# F[ORG]E — Architecture

**Redesign in progress — no real AWS use approved.** Removal of generated
application delivery and organization-source relocation are implemented; the
first project pipeline install is an admin-run CDK bootstrap/deploy, and the
platform provisions no project CDK toolkits.

## Account map

- **Management**: native toolkit/asset-free accounts/OUs, policies, budgets and
  management-owned permission set resources; no workload stores or pipelines.
- **org-infra**: organization repository, self-updating GitOps pipeline and artifacts, delegated Identity
  Center resources and foundation reconciliation.
- **source**: application repositories; each external project will own its
  delivery pipeline, local source triggers, jobs and artifacts alongside them.
  Repositories no longer create cross-account application read/forwarding roles.
- **dns**: optional retained bare parent zones (`createHostedZone`). Project CDK
  owns application zones; registrar changes remain manual.
- **Project accounts**: newly provisioned beta/prod/named sandbox accounts. The
  platform creates accounts, access and protected repositories; projects
  bootstrap their own CDK toolkits and own their workloads.

The organization repository and its local source trigger live beside its pipeline
in org-infra; there is no cross-account organization Git role or forwarding bus.
CDK Pipelines synthesizes only the organization pipeline, self-mutates, then gates
native foundation reconciliation on approval. Reconciliation consumes the original
source revision, assumes only the bound management deployment role, and does not
deploy a management CDK stage or use a management toolkit. Bootstrap creates the
pipeline once; steady foundation reconciliation inspects/preserves its native
template rather than competing with self-mutation as an update owner.
No centralized images account, AMI journal or application ECR-sharing layer remains.

## Native authority and retained safety

CloudFormation is durable ownership authority, including inactive resources.
OrgForgeBootstrapStack records immutable accounts, child/target coordinates and
pending/owned/deleting intent. Checkpoints update a real OU revision tag, not just
metadata. Templates, physical IDs, outputs, tags and health must agree. There is
no separate application-state backend or aggregate last-success transaction;
pipeline artifact S3/KMS and normal CDK asset stores are not ownership databases.

Generated config/live context are disposable projections. CODE_ZIP needs no Git
history for identity. Missing/foreign stacks, failed state and writer conflicts
fail closed. Config removal never closes accounts; explicit retirement remains
separate. Reenable preserves original identities rather than recreating names.
Explicit retirement checkpoints verified deactivation evidence and closure
intent/result in the management root. Retired-account targets remain historical
ownership records but are excluded from executable deployment/readiness reads;
interrupted closure-result checkpoints recover from Organizations state without
assuming a role in the retired member. Unrecorded absence is not retirement.

## Identity Center and GitOps

Organization CI reconciles config with native ownership and dependency-ordered,
per-stack checkpoints. The platform toolkit covers org-infra only; project
accounts bootstrap their own CDK toolkits during the admin-run first install.
Asset-free native platform stacks (member access, repositories, DNS and project
handoff roles) default to bootstrapless synthesis and require no target toolkit
SSM version parameter or asset publishing. These defaults reject file/Docker
assets; asset-bearing changes need an explicit deployment design. The organization
pipeline keeps normal CDK synthesis and its org-infra toolkit.
Identity-disabled
fresh installs make no identity calls; disabling managed identity deletes/waits
only assignment stacks and retains reusable groups/sets. OrganizationAdmin is the
management-owned permission set; delegated org-infra consumes the owned ARNs.
Assignment tuple identities stay stable when declarations are reordered.

Repository creation does not depend on an enabled/discovered account. A
`repository:false` declaration is account-only. Org-forge must not adopt external
application pipeline/support stacks as update/delete targets. Platform-side
delivery fencing dissolved with the controller: project pipelines are built and
authorized entirely by project CDK under the deploying admin's authority;
application decommissioning remains project-owned. Project pipeline approvals
are likewise project-owned — the platform `ReleaseApprover` permission set
approves only the organization pipeline. Projects share the source account;
cross-project isolation there is an administrative responsibility, not a
platform-enforced guarantee.

## Trust and verification boundaries

Bootstrap's final management trust is the native org-infra account principal plus
exact OrgForgeDeployBuildRole PrincipalArn. Reruns preserve narrowed trust. Member
platform access does not admit obsolete application build roles. Human access and
machine trust are separate. Beta/prod admin sessions use an exact project bridge
to reach either the repository-only Author role or the separate administrative
SourceDeploy role. SourceDeploy supports standard source bootstrap/initial deploy;
its ARN is a native foundation output. It intentionally grants broad authority
inside the shared source account, not a permissions-boundary isolation model.
Cross-account access still requires the destination's trust. Inactive foundation
trust/policies fence this platform-provided path, not administrator-created
alternatives or externally owned pipeline permissions.

The V2 QUEUED organization pipeline does not lock manual bootstrap/reconciliation/
retirement writers. Exclude overlap. Native fingerprints detect some conflicts;
multi-stack work can partially apply and must recover from the native journal.

Local tests, read-only deployed structure and live acceptance are distinct.
`control-plane structure verified` is not proof of real events, KMS transfer,
application self-update, isolation enforcement or workload deployment.

## Cost discipline

No NAT, database, Config, GuardDuty, Security Hub or CloudTrail by default. Budgets
email subscribers directly. Route 53, builds/pipelines, S3/KMS and project-owned
ECR incur usage costs. Optional S3 encryption-header denial is default-off;
bucket-default encryption alone is insufficient. Canary-test service writers.
