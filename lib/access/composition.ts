import type { Construct } from 'constructs';
import { OrgForgeAccessResourcesStack } from './access-stack.js';
import { OrgForgeAccessAssignmentsStack } from './assignment-stack.js';
import { DELEGATED_ACCESS_STACK, MEMBER_ASSIGNMENTS_STACK } from './permission-set-outputs.js';
import { MANAGEMENT_PERMISSION_SET, resolveAccessAssignments } from './resolve-access.js';
import * as iam from 'aws-cdk-lib/aws-iam';
import { developerRepositoryStatements, permissionSetInlinePolicy } from '../project-delivery/repository-permissions.js';
import { diagnosticsRetained, DIAGNOSTICS_GROUP } from './diagnostics-model.js';
import { requireDiagnosticsArn } from './diagnostics-ownership.js';

type AccessInputs = Parameters<typeof resolveAccessAssignments>[0];

export function legacyDeveloperInlinePolicy({ config, generated, eligibleProjectKeys }: AccessInputs) {
  const repositories = config.projects.flatMap((p) => p.repository === false || eligibleProjectKeys?.has(p.key) ? [] : [
    { arn: `arn:aws:codecommit:${config.homeRegion}:${generated.accountIds.source}:${p.repository}`, branch: p.delivery.branch },
  ]);
  return permissionSetInlinePolicy(developerRepositoryStatements({ repositories }));
}

export function composeDelegatedAccess(scope: Construct, input: AccessInputs & { eligibleProjectKeys: ReadonlySet<string> }) {
  const { config, generated } = input;
  if (!config.identity.enabled) return undefined;
  const ownedArn = generated.identityCenter.permissionSetArns?.[MANAGEMENT_PERMISSION_SET];
  if (!ownedArn) throw new Error(`missing management-owned permission-set ARN '${MANAGEMENT_PERMISSION_SET}'`);
  requireDiagnosticsArn(config, generated);
  const pipelines = [`arn:aws:codepipeline:${config.homeRegion}:${generated.accountIds.orgInfra}:OrgForgeOrganizationPipeline`];
  const actions = pipelines.map((p) => p + '/*/*');
  const approval = permissionSetInlinePolicy([
    new iam.PolicyStatement({ actions: ['codepipeline:GetPipeline', 'codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution', 'codepipeline:ListPipelineExecutions', 'codepipeline:ListActionExecutions'], resources: pipelines }),
    new iam.PolicyStatement({ actions: ['codepipeline:PutApprovalResult'], resources: actions }),
    new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['codepipeline:PutApprovalResult'], notResources: actions }),
  ]);
  const resources = new OrgForgeAccessResourcesStack(scope, DELEGATED_ACCESS_STACK, {
    instanceArn: generated.identityCenter.instanceArn, identityStoreId: generated.identityCenter.identityStoreId,
    groups: [...config.identity.groups, ...(diagnosticsRetained(config, generated) ? [DIAGNOSTICS_GROUP] : [])],
    permissionSets: Object.fromEntries(Object.entries(config.identity.permissionSets).filter(([name]) => name !== MANAGEMENT_PERMISSION_SET).map(([name, set]) => [name, { ...set,
      ...(name === 'CodeCommitDeveloper' ? { inlinePolicy: legacyDeveloperInlinePolicy(input) } : name === 'ReleaseApprover' ? { inlinePolicy: approval } : {}) }])),
  });
  const assignments = new OrgForgeAccessAssignmentsStack(scope, MEMBER_ASSIGNMENTS_STACK, {
    instanceArn: generated.identityCenter.instanceArn, groupIds: resources.groupIds,
    permissionSetArns: resources.permissionSetArns,
    assignments: resolveAccessAssignments(input).member.map((a) => ({ group: a.group, permissionSet: a.permissionSet, targetAccountId: a.accountId })),
  });
  return { resources, assignments };
}
