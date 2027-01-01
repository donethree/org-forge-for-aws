# Project entitlement policy contract

| Grant | Resource | Allowed actions |
| --- | --- | --- |
| Debug | `orgforge-local-*` CodePipeline pipelines in the role's own account | `GetPipelineState`, `GetPipelineExecution`, `ListPipelineExecutions`, `ListActionExecutions` |
| Debug | Streams in `/orgforge/project-debug/*` log groups in the role's own account | `GetLogEvents` (use an explicit group and stream name) |
| Admin | Assigned account | AWS-managed `AdministratorAccess`, subject to organizational guardrails. Project access does not perform a per-grant isolation check or require a project pipeline. |

Debug is intended for diagnostics deliberately published in the environment's own account. The policy compares `aws:ResourceAccount` with `${aws:PrincipalAccount}` in an IAM condition so a definition is reusable without granting access to an identically named resource in another account. It grants no artifact reads or general CloudFormation metadata. Do not publish secrets or higher-tier data to these namespaces. Project-scoped use of the existing organization diagnostics helpers is not part of this grant.
