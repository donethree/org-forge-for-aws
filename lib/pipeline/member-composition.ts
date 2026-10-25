import { App, type Stack } from 'aws-cdk-lib';
import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { LiveContext } from '../config/live-context.js';
import type { ActiveAccount, CfnTemplate } from '../inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import { APP_REPOS_STACK, CENTRAL_STACK, IMAGES_STACK, projectPipelineStackName } from './target-selection.js';
import { composeDelegatedAccess } from '../access/composition.js';
import { DELEGATED_ACCESS_STACK } from '../access/permission-set-outputs.js';
import { resolveAccessAssignments } from '../access/resolve-access.js';
import { resolveGroupIds } from '../access/deploy-access.js';
import { OrgForgeAccessAssignmentsStack } from '../access/assignment-stack.js';
import { MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { managementSynthesizer } from '../management/management-synthesizer.js';
import { CentralDomainStack } from '../dns/central-domain-stack.js';
import { ImagesStack } from '../images/images-stack.js';
import { resolveEcrAccess } from '../images/ecr-access.js';
import { AppReposStack, appGitReadRoleName } from '../source/app-repos-stack.js';
import { SourceInfrastructureStack } from '../source/source-infrastructure-stack.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../infrastructure/organization-pipeline-stack.js';
import { OrgForgeProjectPipelineStack, projectPipelineRoleName, projectBuildRoleArns, projectArtifactBucketName } from '../infrastructure/project-pipeline-stack.js';
import { MemberBaselineStack } from '../members/member-baseline-stack.js';

/** Used by the offline CLI and native executor; no application-state reads. */
export function composeMemberStacks(app: App, input: { config: OrganizationConfig; generated: GeneratedConfig;
  targets?: DeploymentTarget[]; bootstrapOnly?: boolean; active?: ActiveAccount[]; installationId?: string }): Stack[] {
  const { config, generated, targets } = input;
  const selected = (name: string) => targets ? targets.some((t) => t.kind === 'member' && t.action === 'deploy' && t.stackName === name)
    : ['SourceInfrastructureStack', 'OrganizationPipelineStack'].includes(name);
  const infra = generated.accountIds.orgInfra; const source = generated.accountIds.source;
  const region = config.homeRegion; const bucket = organizationArtifactBucketName(config.organizationName);
  const bus = `arn:aws:events:${region}:${infra}:event-bus/org-forge-org-bus`;
  const stacks: Stack[] = [];
  if (selected('SourceInfrastructureStack')) stacks.push(new SourceInfrastructureStack(app, 'SourceInfrastructureStack', {
    organizationName: config.organizationName, orgInfraEventBusArn: bus, orgInfraAccountId: infra,
    artifactBucketArn: `arn:aws:s3:::${bucket}`, orgInfraRegion: region,
  }));
  if (selected('OrganizationPipelineStack')) stacks.push(new OrganizationPipelineStack(app, 'OrganizationPipelineStack', {
    gitReadRoleArn: `arn:aws:iam::${source}:role/OrgForgeGitReadRole`, repositoryArn: `arn:aws:codecommit:${region}:${source}:organization`,
    sourceAccountId: source, managementAccountId: generated.managementAccountId, organizationName: config.organizationName,
    artifactBucketName: bucket, busName: 'org-forge-org-bus',
  }));
  if (input.bootstrapOnly) return stacks;
  if (selected(DELEGATED_ACCESS_STACK) && !input.bootstrapOnly) {
    const access = composeDelegatedAccess(app, { config, generated });
    if (access) stacks.push(access.resources, access.assignments);
  }
  if (selected(CENTRAL_STACK)) stacks.push(new CentralDomainStack(app, CENTRAL_STACK, { parentDomains: config.dns.parentDomains }));
  const projects = config.projects.filter((p) => selected(projectPipelineStackName(p.key)));
  if (selected(APP_REPOS_STACK)) stacks.push(new AppReposStack(app, APP_REPOS_STACK, {
    projects: projects.map((p) => ({ key: p.key, repository: p.repository })), orgInfraAccountId: infra,
    pipelineRoleArns: Object.fromEntries(projects.filter((p) => typeof p.repository === 'string')
      .map((p) => [p.repository as string, `arn:aws:iam::${infra}:role/${projectPipelineRoleName(p.key)}`])),
    orgInfraEventBusArn: bus, organizationName: config.organizationName, orgInfraRegion: region,
  }));
  if (selected(IMAGES_STACK)) stacks.push(new ImagesStack(app, IMAGES_STACK, {
    installationId: input.installationId ?? `org-forge:${generated.managementAccountId}:${generated.organizationId}`,
    access: resolveEcrAccess({ config, orgInfraAccountId: infra, partition: 'aws', active: input.active ?? Object.entries(generated.accountIds.projects ?? {})
      .flatMap(([projectKey, envs]) => Object.entries(envs).map(([envKey, accountId]) => ({ key: `project/${projectKey}/${envKey}`, projectKey, envKey, accountId, regions: [] }))) }),
  }));
  for (const project of projects) stacks.push(new OrgForgeProjectPipelineStack(app, projectPipelineStackName(project.key), {
    project, homeRegion: region, accountIds: { ...generated.accountIds.projects?.[project.key] }, imagesAccountId: generated.accountIds.images ?? '',
    artifactBucketName: projectArtifactBucketName(config.organizationName, project.key),
    appRepositoryName: project.repository as string, appRepositoryArn: `arn:aws:codecommit:${region}:${source}:${project.repository}`,
    appGitReadRoleArn: `arn:aws:iam::${source}:role/${appGitReadRoleName(project.key)}`, sourceAccountId: source, busName: 'org-forge-org-bus',
  }));
  return stacks;
}

export function synthesizeMemberTemplates(input: { config: OrganizationConfig; context: LiveContext; manifest: DeploymentManifest }): Record<string, CfnTemplate> {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = composeMemberStacks(app, { config: input.config, generated: input.context.generated, targets: input.manifest.targets,
    active: input.context.active, installationId: input.context.inventory.manifest.installation.installationId });
  const assembly = app.synth();
  const result: Record<string, CfnTemplate> = {};
  for (const stack of stacks) {
    const target = input.manifest.targets.find((t) => t.kind === 'member' && t.stackName === stack.stackName && t.action === 'deploy');
    if (target) result[target.key] = assembly.getStackArtifact(stack.artifactId).template as CfnTemplate;
  }
  for (const target of input.manifest.targets.filter((t) => t.kind === 'member' && t.purpose === 'baseline' && t.action === 'deploy')) {
    const baselineApp = new App({ context: { '@aws-cdk/core:versionReporting': false, ...(target.projectKey ? { projectKey: target.projectKey } : {}) } });
    const stack = new MemberBaselineStack(baselineApp, target.stackName, {
      orgInfraAccountId: input.context.generated.accountIds.orgInfra,
      initializationMode: target.projectKey ? 'project' : 'foundation', projectKey: target.projectKey,
      buildRoleArnsByProject: Object.fromEntries(input.config.projects.map((p) => [p.key, projectBuildRoleArns(p, input.context.generated.accountIds.orgInfra, input.config.homeRegion)])),
      imagesAccountId: input.context.generated.accountIds.images, imagesRegion: input.config.homeRegion,
      env: { account: target.accountId, region: target.region },
    });
    result[target.key] = baselineApp.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
  }
  return result;
}

export function synthesizeManagementAssignments(input: { config: OrganizationConfig; context: LiveContext; groupOutputs: Record<string, string> }): CfnTemplate | undefined {
  if (!input.config.identity.enabled) return undefined;
  const assignments = resolveAccessAssignments({ config: input.config, generated: input.context.generated }).management.map((a) => ({
    group: a.group, permissionSet: a.permissionSet, targetAccountId: a.accountId,
  }));
  const groups = resolveGroupIds([...new Set(assignments.map((a) => a.group))], input.groupOutputs);
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessAssignmentsStack(app, MGMT_ASSIGNMENTS_STACK, { instanceArn: input.context.generated.identityCenter.instanceArn,
    groupIds: groups, permissionSetArns: input.context.generated.identityCenter.permissionSetArns ?? {}, assignments, synthesizer: managementSynthesizer() });
  return app.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
}
