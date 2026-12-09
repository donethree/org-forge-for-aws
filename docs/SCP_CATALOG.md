# Optional service control policies

Select built-in SCPs in `config/organization.config.ts`. No optional SCPs are enabled by default. The existing baseline and `FullAWSAccess` are not part of the catalog. SCPs restrict member principals; they don't grant permissions or constrain the management account or service-linked roles.

## Migrate and select controls

Replace `security.extraScps` with `security.scps` in existing configs. To preserve current behavior, carry over only legacy controls you have verified are attached. Values that were skipped because the baseline was adopted or guardrails were disabled would introduce new denies if copied. Add `scps: []` to every project without a selection. Both lists are required; omission and the old field fail validation. For example, these are excerpts from a larger config:

```ts
security: { scpGuardrails: true, requireReviewForSCPChanges: true, costProfile: 'minimal', scps: [] },
projects: [{ key: 'payments', scps: [] /* other project fields */ }],
```

Root selections apply to the organization root and can affect foundation operations, builds, artifact access, and recovery. A project selection applies to its **whole native project OU**, including prod, beta, sandbox, and retained accounts. A repo-only OU can be empty; applying an SCP there does not affect its repository in the shared source account. A root SCP can affect that account. Inherited restrictions intersect with restrictions at a project OU; project selections cannot override root denies.

| Selection | Scope | What it denies and what it can affect |
| --- | --- | --- |
| `deny-gpu-instances` | Root, project | Denies `ec2:RunInstances` for the legacy GPU and accelerator families. It is not a cost cap or a ban on all accelerators. [EC2 reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonec2.html) |
| `deny-unencrypted-s3-uploads` | Root, project | Requires an explicit `AES256` or `aws:kms` upload header for `s3:PutObject`. Bucket default encryption alone does not satisfy the policy; it can affect multipart uploads, DSSE-KMS, and artifact or log delivery. [S3 reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazons3.html) |
| `identity.deny-iam-user-create` | Root, project | Denies `iam:CreateUser`; it does not disable existing IAM users or revoke credentials. Provisioning workflows that create IAM users can be affected. [IAM reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_awsidentityandaccessmanagementiam.html) |
| `region.restrict-requested-regions` | Root, project | Use `{ id: 'region.restrict-requested-regions', allowedRegions: ['us-west-2'] }`. This denies API endpoint requests outside the allowlist, not a data residency guarantee. Include the home and configured deployment Regions. IAM, CloudFront, Organizations, and Route 53 global APIs are exempt; regional STS, KMS, ACM, and Route 53 Resolver are not, even when a global workflow depends on them. [AWS endpoint condition](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-requestedregion) |

Use `scpGuardrails: true` when selecting controls. `requireReviewForSCPChanges: false` does not bypass the existing approval. The catalog does not accept raw policy JSON or per-environment settings.

## Apply, change, or clear a selection

1. For an existing installation, have the management operator update the native `OrgForgeBootstrapStack` role policy for `OrgForgeDeploymentRole` to include read-only `organizations:ListPoliciesForTarget`. The current management bootstrap template includes it. This read is needed even for an unchanged legacy attachment; it adds no new trust or policy mutation authority.
2. Reconcile the baseline and affected topology first. For a newly configured project, start with `scps: []`; select controls in a separate revision after the OU exists.
3. Review the source revision via the existing `ApproveFoundation` step. There is no SCP preview or additional approval. Reconcile verifies exact native targets, membership, policy ownership and attachment capacity before writing changes. See its normal logs for failure details. Standalone `phase2` cannot attach, update, or detach optional policies.
4. To remove an optional deny, delete its selection and approve the revision. Clearing a project's list before removing the project requires its own revision. Reconcile detaches unused optional policies without deleting or replacing their physical resources. It does not detach unmanaged policies. A previously unused slot can be reused for future selections.

Direct attachment limits include the baseline, `FullAWSAccess`, and manually managed policies. An update can fail capacity checking even if the final count fits, because AWS may attach before detaching. Do not use an out-of-band name match as recovery evidence. See [Recovery](RECOVERY.md#optional-scp-drift-or-interrupted-reconcile).
