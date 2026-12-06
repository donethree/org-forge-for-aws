# Project entitlement policy contract

| Grant | Resource | Allowed actions |
| --- | --- | --- |
| Git | Exact CodeCommit repository ARN | `GitPull`, `GitPush`, `CreatePullRequest`, and the PR/file-history review actions in `handler.cjs` |
| Maintainer | Same exact repository ARN | PR review, `UpdatePullRequestApprovalState`, and `MergePullRequestBySquash` with the exact delivery ref present |
| Debug | `orgforge-local-*` CodePipeline pipelines in the role's own account | `GetPipelineState`, `GetPipelineExecution`, `ListPipelineExecutions`, `ListActionExecutions` |
| Debug | Streams in `/orgforge/project-debug/*` log groups in the role's own account | `GetLogEvents` (use an explicit group and stream name) |
| Admin | Assigned account | AWS-managed `AdministratorAccess`, subject to organizational guardrails. The operator verifies the platform controls before enabling live grants; no per-grant isolation check or project pipeline is required. |

The Git push deny matches **any** non-feature ref, including tags. CodeCommit's initial no-ref receive-pack authorization is intentionally not denied, per [AWS's branch authorization guidance](https://docs.aws.amazon.com/codecommit/latest/userguide/how-to-conditional-branch.html); only the subsequent calls carry the refs. Verify feature-only and mixed-ref behavior against a real project before claiming isolation. Merge requires a destination ref and does not grant approval-rule creation, mutation, or override, direct ref writes, pipeline approvals, or deployment.

Debug is intended for diagnostics deliberately published in the environment's own account. The policy compares `aws:ResourceAccount` with `${aws:PrincipalAccount}` in an IAM condition so a definition is reusable without granting access to an identically named resource in another account. It grants no shared-source logs, artifact reads, or general CloudFormation metadata. Do not publish secrets or higher-tier data to these namespaces. Project-scoped use of the existing organization diagnostics helpers is not part of this grant.
