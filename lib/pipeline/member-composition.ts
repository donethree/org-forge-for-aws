import { App, type Stack } from 'aws-cdk-lib';
import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { LiveContext } from '../config/live-context.js';
import type { ActiveAccount, CfnTemplate } from '../inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import { activeRepositoryProjects, APP_REPOS_STACK, CENTRAL_STACK } from './target-selection.js';
import { composeDelegatedAccess } from '../access/composition.js';
import { DELEGATED_ACCESS_STACK } from '../access/permission-set-outputs.js';
import { resolveAccessAssignments } from '../access/resolve-access.js';
import { resolveGroupIds } from '../access/deploy-access.js';
import { OrgForgeAccessAssignmentsStack } from '../access/assignment-stack.js';
import { MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { managementSynthesizer } from '../management/management-synthesizer.js';
import { CentralDomainStack } from '../dns/central-domain-stack.js';
import { AppReposStack } from '../source/app-repos-stack.js';
import { OrganizationSourceStack } from '../infrastructure/organization-source-stack.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../infrastructure/organization-pipeline-stack.js';
import { MemberBaselineStack } from '../members/member-baseline-stack.js';
import { platformToolkitSpec } from '../bootstrap/platform-toolkit.js';
import { renderToolkitTemplate } from '../bootstrap/toolkit-template.js';
import { ProjectFoundationStack } from '../project-delivery/foundation-stack.js';
import { ProjectAuthorBridgeStack } from '../project-delivery/author-bridge-stack.js';
import { buildDeliveryContract } from '../project-delivery/contract.js';
import type { ProjectDeliveryContract } from '../project-delivery/types.js';
import { requireDiagnosticsArn } from '../access/diagnostics-ownership.js';
import { selectNewProjectAccessKeys } from '../project-access/plan.js';

/** Used by the offline CLI and native executor; no application-state reads. */
export function composeMemberStacks(app: App, input: { config: OrganizationConfig; generated: GeneratedConfig;
  targets?: DeploymentTarget[]; bootstrapOnly?: boolean; active?: ActiveAccount[]; installationId?: string; context?: LiveContext; importControl?: 'automatic-v1' }): Stack[] {
  const { config, generated, targets } = input;
  if (![generated.managementAccountId, generated.accountIds.orgInfra, generated.accountIds.source].every((id) => /^\d{12}$/.test(id))) {
    throw new Error('member/pipeline synthesis requires complete discovered management, org-infra and source account IDs');
  }
  const selected = (name: string) => targets ? targets.some((t) => t.kind === 'member' && t.action === 'deploy' && t.stackName === name)
    : ['OrganizationSourceStack', 'OrganizationPipelineStack'].includes(name);
  const infra = generated.accountIds.orgInfra; const source = generated.accountIds.source;
  const region = config.homeRegion; const bucket = organizationArtifactBucketName(config.organizationName);
  const binding = { version: 1 as const, installationId: input.installationId ?? `org-forge:${generated.managementAccountId}:${generated.organizationId}`,
    managementAccountId: generated.managementAccountId, orgInfraAccountId: infra, homeRegion: region, repositoryName: 'organization' as const };
  const stacks: Stack[] = [];
  if (selected('OrganizationSourceStack')) stacks.push(new OrganizationSourceStack(app, 'OrganizationSourceStack', { binding }));
  if (selected('OrganizationPipelineStack')) stacks.push(new OrganizationPipelineStack(app, 'OrganizationPipelineStack', {
    binding: { ...binding, ...(input.importControl ? { importControl: input.importControl } : {}) },
    organizationName: config.organizationName, artifactBucketName: bucket, importedAccounts: config.importedAccounts,
  }));
  if (input.bootstrapOnly) return stacks;
  const contracts = new Map<string, ProjectDeliveryContract>();
  for (const target of targets?.filter((t) => ['project-foundation', 'author-bridge'].includes(t.purpose) && t.action === 'deploy') ?? []) {
    if (!input.context) throw new Error('native live context is required to synthesize a project foundation');
    const projectKey = target.projectKey!;
    const contract = contracts.get(projectKey) ?? buildDeliveryContract({ config, context: input.context, projectKey, state: 'active' });
    contracts.set(projectKey, contract);
    if (target.purpose === 'project-foundation') {
      if (contract.source.foundationStackName !== target.stackName || contract.source.accountId !== target.accountId || contract.source.homeRegion !== target.region) throw new Error('project foundation target/native contract mismatch');
      stacks.push(new ProjectFoundationStack(app, target.stackName, { contract }));
    } else {
      const entry = Object.entries(contract.members).find(([, m]) => m.accountId === target.accountId);
      if (!entry?.[1].authorBridgeRoleArn) throw new Error('author bridge target has no active beta/prod contract member');
      stacks.push(new ProjectAuthorBridgeStack(app, `${target.stackName}-${target.accountId}`, { contract, envKey: entry[0],
        stackName: target.stackName, identityCenterEnabled: Boolean(input.context.generated.identityCenter.instanceArn),
        env: { account: target.accountId, region: target.region } }));
    }
  }
  if (selected(DELEGATED_ACCESS_STACK) && !input.bootstrapOnly) {
    const eligibleProjectKeys = input.context ? selectNewProjectAccessKeys(input.context.inventory, config.projects.map(({ key }) => key)) : new Set<string>();
    const access = composeDelegatedAccess(app, { config, generated, eligibleProjectKeys });
    if (access) stacks.push(access.resources, access.assignments);
  }
  if (selected(CENTRAL_STACK)) stacks.push(new CentralDomainStack(app, CENTRAL_STACK, { parentDomains: config.dns.parentDomains }));
  const projects = activeRepositoryProjects(config, generated);
  if (selected(APP_REPOS_STACK)) stacks.push(new AppReposStack(app, APP_REPOS_STACK, {
    projects: projects.map((p) => ({ key: p.key, repository: p.repository })),
  }));
  return stacks;
}

export function synthesizeMemberTemplates(input: { config: OrganizationConfig; context: LiveContext; manifest: DeploymentManifest; importControl?: 'automatic-v1' }): Record<string, CfnTemplate> {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = composeMemberStacks(app, { config: input.config, generated: input.context.generated, targets: input.manifest.targets,
    active: input.context.active, installationId: input.context.inventory.manifest.installation.installationId, context: input.context, importControl: input.importControl });
  const assembly = app.synth();
  const result: Record<string, CfnTemplate> = {};
  for (const target of input.manifest.targets.filter((t) => t.kind === 'bootstrap' && t.action === 'deploy')) {
    result[target.key] = renderToolkitTemplate(platformToolkitSpec({ target,
      installationId: input.context.inventory.manifest.installation.installationId, orgInfraAccountId: input.context.generated.accountIds.orgInfra }));
  }
  for (const stack of stacks) {
    const candidates = input.manifest.targets.filter((t) => t.kind === 'member' && t.stackName === stack.stackName && t.action === 'deploy');
    const target = candidates.find((t) => t.accountId === stack.account) ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (target) result[target.key] = assembly.getStackArtifact(stack.artifactId).template as CfnTemplate;
  }
  for (const target of input.manifest.targets.filter((t) => t.kind === 'member' && t.purpose === 'baseline' && t.action === 'deploy')) {
    const baselineApp = new App({ context: { '@aws-cdk/core:versionReporting': false } });
    const stack = new MemberBaselineStack(baselineApp, target.stackName, {
      orgInfraAccountId: input.context.generated.accountIds.orgInfra,
      initializationMode: 'foundation',
      env: { account: target.accountId, region: target.region },
    });
    result[target.key] = baselineApp.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
  }
  return result;
}

export function managementAssignmentProps(input: { config: OrganizationConfig; context: LiveContext; groupOutputs: Record<string, string> }) {
  if (!input.config.identity.enabled) return undefined;
  requireDiagnosticsArn(input.config, input.context.generated);
  const assignments = resolveAccessAssignments({ config: input.config, generated: input.context.generated }).management.map((a) => ({
    group: a.group, permissionSet: a.permissionSet, targetAccountId: a.accountId,
  }));
  const groups = resolveGroupIds([...new Set(assignments.map((a) => a.group))], input.groupOutputs);
  return { instanceArn: input.context.generated.identityCenter.instanceArn,
    groupIds: groups, permissionSetArns: input.context.generated.identityCenter.permissionSetArns ?? {}, assignments };
}

export function synthesizeManagementAssignments(input: { config: OrganizationConfig; context: LiveContext; groupOutputs: Record<string, string> }): CfnTemplate | undefined {
  const props = managementAssignmentProps(input);
  if (!props) return undefined;
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessAssignmentsStack(app, MGMT_ASSIGNMENTS_STACK, { ...props, synthesizer: managementSynthesizer() });
  return app.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
}
