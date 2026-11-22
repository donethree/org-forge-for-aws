/** Plain representative CloudFormation data for orchestration tests. These are
 * inputs to native ownership/lifecycle logic, not claims about CDK rendering. */
import type { OrganizationConfig } from '../../lib/config/schema.js';
import type { GeneratedConfig } from '../../lib/config/generate.js';
import type { LiveContext } from '../../lib/config/live-context.js';
import type { CfnTemplate, InventorySnapshot, OwnedStackSnapshot } from '../../lib/inventory/types.js';
import type { DeploymentManifest } from '../../lib/pipeline/deployment-manifest.js';
import type { PermissionSetDefinition } from '../../lib/access/access-stack.js';
import { projectStackName, envOutputKey } from '../../lib/management/org-forge-project-stack.js';
import { foundationEmail } from '../../lib/config/schema.js';
import { reconcileTopology } from '../../lib/inventory/reconcile.js';
import { resolveAccessAssignments } from '../../lib/access/resolve-access.js';
import { managementOwnedSets, preserveDisabledDiagnostics } from '../../lib/access/diagnostics-ownership.js';
import { groupOutputKey, permissionSetOutputKey } from '../../lib/access/permission-set-outputs.js';
import { buildDeliveryContract } from '../../lib/project-delivery/contract.js';
import { deliveryNames } from '../../lib/project-delivery/names.js';
import { resolveGroupIds } from '../../lib/access/deploy-access.js';
import { organizationPipelineTemplate } from './organization-pipeline.js';

const retained = (Type: string, Properties: Record<string, unknown>) => ({ Type, DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain', Properties });
const output = (id: string, attribute: string) => ({ Value: { 'Fn::GetAtt': [id, attribute] } });
export function rootTemplate(): CfnTemplate {
  return { Resources: {
    InfrastructureOU: retained('AWS::Organizations::OrganizationalUnit', { Name: 'Infrastructure', ParentId: 'r-example' }),
    ApplicationsOU: retained('AWS::Organizations::OrganizationalUnit', { Name: 'Applications', ParentId: 'r-example' }),
    OrgInfraAccount: retained('AWS::Organizations::Account', { AccountName: 'org-infra', Email: 'aws+org-infra@example.com', ParentIds: [{ Ref: 'InfrastructureOU' }] }),
    SourceAccount: retained('AWS::Organizations::Account', { AccountName: 'source', Email: 'aws+source@example.com', ParentIds: [{ Ref: 'InfrastructureOU' }] }),
    DeploymentRole: retained('AWS::IAM::Role', { RoleName: 'OrgForgeDeploymentRole', AssumeRolePolicyDocument: { Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: { 'Fn::Join': ['', ['arn:aws:iam::', { Ref: 'AWS::AccountId' }, ':root']] } } }] } }),
  }, Outputs: { RootId: { Value: 'r-example' }, InfrastructureOuId: { Value: { Ref: 'InfrastructureOU' } }, ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } },
    OrgInfraAccountId: output('OrgInfraAccount', 'AccountId'), SourceAccountId: output('SourceAccount', 'AccountId') } };
}

export function managementTemplates(_scope: unknown, config: OrganizationConfig, ous: { infrastructure: string; applications: string }, inventory?: InventorySnapshot) {
  const templates: Record<string, CfnTemplate> = { OrgForgeFoundationStack: { Resources: {}, Outputs: {} } };
  if (config.foundation.dns.enabled) {
    templates.OrgForgeFoundationStack.Resources.DnsAccount = retained('AWS::Organizations::Account', { AccountName: config.foundation.dns.accountName,
      Email: foundationEmail(config.accountEmail, config.foundation.dns.accountName), ParentIds: [ous.infrastructure] });
    templates.OrgForgeFoundationStack.Outputs!.DnsAccountId = output('DnsAccount', 'AccountId');
  }
  for (const project of config.projects) {
    const template: CfnTemplate = { Resources: { ProjectOU: retained('AWS::Organizations::OrganizationalUnit', { Name: project.key, ParentId: ous.applications }) }, Outputs: {} };
    const envs = [
      ...(project.environments.beta?.enabled ? [{ kind: 'beta' as const, key: 'beta', env: project.environments.beta }] : []),
      ...(project.environments.prod?.enabled ? [{ kind: 'prod' as const, key: 'prod', env: project.environments.prod }] : []),
      ...(project.environments.sandbox ?? []).filter((s) => s.enabled).map((s) => ({ kind: 'sandbox' as const, key: s.name, env: s })),
    ];
    for (const env of envs) {
      const id = `Account${envOutputKey(env.kind, env.kind === 'sandbox' ? env.key : undefined)}`;
      template.Resources[id] = retained('AWS::Organizations::Account', { AccountName: env.env.accountName, Email: env.env.email, ParentIds: [{ Ref: 'ProjectOU' }] });
      template.Outputs![envOutputKey(env.kind, env.kind === 'sandbox' ? env.key : undefined)] = output(id, 'AccountId');
    }
    templates[projectStackName(project.key)] = template;
  }
  const result = inventory ? reconcileTopology({ config, inventory, freshTemplates: templates }).templates : templates;
  return Object.entries(result).map(([stackName, template]) => ({ stackName, templateBody: JSON.stringify(template) }));
}
export function ownershipTemplate(config: OrganizationConfig, identity: GeneratedConfig['identityCenter'], diagnostics?: PermissionSetDefinition, owner?: OwnedStackSnapshot) {
  if (!config.identity.enabled) return undefined;
  const sets = managementOwnedSets(config, diagnostics);
  let template: CfnTemplate = { Resources: Object.fromEntries(Object.entries(sets).map(([name, set]) => [name, { Type: 'AWS::SSO::PermissionSet',
    Properties: { Name: name, InstanceArn: identity.instanceArn, SessionDuration: `PT${set.sessionHours}H`, ManagedPolicies: set.policies, ...(set.inlinePolicy ? { InlinePolicy: set.inlinePolicy } : {}) } }])),
    Outputs: Object.fromEntries(Object.keys(sets).map((name) => [permissionSetOutputKey(name), output(name, 'PermissionSetArn')])) };
  if (!config.identity.permissions.diagnostics.enabled) template = preserveDisabledDiagnostics(template, owner);
  return { stackName: 'OrgForgeAccessOwnershipStack', templateBody: JSON.stringify(template) };
}
export function memberTemplates(input: { config: OrganizationConfig; context: LiveContext; manifest: DeploymentManifest }): Record<string, CfnTemplate> {
  const { config, context, manifest } = input;
  return Object.fromEntries(manifest.targets.filter((t) => ['member', 'bootstrap'].includes(t.kind) && t.action === 'deploy').map((target) => {
    let template: CfnTemplate = { Resources: { Role: retained('AWS::IAM::Role', { RoleName: 'OrgForgeMemberDeployRole', AssumeRolePolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: `arn:aws:iam::${context.generated.accountIds.orgInfra}:role/OrgForgeDeployBuildRole` } }] } }) } };
    if (target.stackName === 'OrganizationPipelineStack') template = organizationPipelineTemplate();
    else if (target.stackName === 'OrganizationSourceStack') template = { Resources: { Organization: retained('AWS::CodeCommit::Repository', { RepositoryName: 'organization' }) } };
    else if (target.stackName === 'AppReposStack') template = { Resources: Object.fromEntries(config.projects.filter((p) => p.repository !== false && context.active.some((a) => a.projectKey === p.key))
      .map((p) => [`Repository${p.key.replaceAll('-', '')}`, retained('AWS::CodeCommit::Repository', { RepositoryName: p.repository })])) };
    else if (target.stackName === 'CentralDomainStack') template = { Resources: Object.fromEntries(config.dns.parentDomains.map((domain, i) => [`Zone${i}`, retained('AWS::Route53::HostedZone', { Name: domain })])) };
    else if (target.stackName === 'OrgForgeAccessStack') {
      const groups = [...config.identity.groups];
      if (config.identity.permissions.diagnostics.enabled || context.generated.identityCenter.permissionSetArns?.OrgForgeDiagnostics) groups.push('OrgForgeDiagnostics');
      template = { Resources: Object.fromEntries([...groups.map((name) => [name, { Type: 'AWS::IdentityStore::Group', Properties: { DisplayName: name, IdentityStoreId: context.generated.identityCenter.identityStoreId } }]),
        ...Object.entries(config.identity.permissionSets).filter(([name]) => name !== 'OrganizationAdmin').map(([name, set]) => [name, { Type: 'AWS::SSO::PermissionSet', Properties: { Name: name, InstanceArn: context.generated.identityCenter.instanceArn, SessionDuration: `PT${set.sessionHours}H` } }])]),
        Outputs: Object.fromEntries(groups.map((name) => [groupOutputKey(name), output(name, 'GroupId')])) };
    } else if (target.stackName === 'OrgForgeAccessMemberAssignmentsStack') template = { Resources: Object.fromEntries(resolveAccessAssignments({ config, generated: context.generated }).member.map((a, i) => [`Assignment${i}`, { Type: 'AWS::SSO::Assignment', Properties: { PermissionSetArn: `arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456`, TargetId: a.accountId, PrincipalType: 'GROUP', PrincipalId: a.group } }])) };
    else if (['project-foundation', 'author-bridge'].includes(target.purpose)) {
      const contract = buildDeliveryContract({ config, context, projectKey: target.projectKey!, state: 'active' }); const names = deliveryNames(contract.installationId, contract.projectKey);
      if (target.purpose === 'project-foundation') template = { Resources: {
        Author: retained('AWS::IAM::Role', { RoleName: names.authorRoleName, AssumeRolePolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: `arn:aws:iam::${target.accountId}:root` } }] } }),
        Deploy: retained('AWS::IAM::Role', { RoleName: names.sourceDeploymentRoleName }), Policy: retained('AWS::IAM::ManagedPolicy', { ManagedPolicyName: `${names.protectedPrefix}AuthorPolicy`, PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'codecommit:GitPull', Resource: contract.repository.arn }] } }),
      }, Metadata: { OrgForgeDeliveryFoundation: { version: 3, installationId: contract.installationId, projectKey: contract.projectKey, authorRoleName: names.authorRoleName, sourceDeploymentRoleName: names.sourceDeploymentRoleName } }, Outputs: { OrgForgeSourceDeploymentRoleArn: output('Deploy', 'Arn') } };
      else template = { Resources: { Bridge: retained('AWS::IAM::Role', { RoleName: names.authorBridgeRoleName }) } };
    }
    return [target.key, template];
  }));
}
export function managementAssignments(input: { config: OrganizationConfig; context: LiveContext; groupOutputs: Record<string, string> }): CfnTemplate | undefined {
  if (!input.config.identity.enabled) return undefined;
  const assignments = resolveAccessAssignments({ config: input.config, generated: input.context.generated }).management;
  const groups = resolveGroupIds([...new Set(assignments.map((a) => a.group))], input.groupOutputs);
  return { Resources: Object.fromEntries(assignments.map((a, i) => [`Assignment${i}`, { Type: 'AWS::SSO::Assignment', Properties: {
    InstanceArn: input.context.generated.identityCenter.instanceArn, PermissionSetArn: input.context.generated.identityCenter.permissionSetArns?.[a.permissionSet], PrincipalType: 'GROUP', PrincipalId: groups[a.group], TargetId: a.accountId, TargetType: 'AWS_ACCOUNT',
  } }])) };
}
