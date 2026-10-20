import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { readLiveContext } from '../lib/config/live-context.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { composeDelegatedAccess } from '../lib/access/composition.js';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';
import { projectPipelineStackName, APP_REPOS_STACK, CENTRAL_STACK, IMAGES_STACK } from '../lib/pipeline/target-selection.js';
import { buildDeploymentManifest, desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { DELEGATED_ACCESS_STACK } from '../lib/access/permission-set-outputs.js';
import { ImagesStack } from '../lib/images/images-stack.js';
import { OrgForgeProjectPipelineStack } from '../lib/infrastructure/project-pipeline-stack.js';
import { projectPipelineRoleName, projectArtifactBucketName, projectBuildRoleArns } from '../lib/infrastructure/project-pipeline-stack.js';
import { AppReposStack, appGitReadRoleName } from '../lib/source/app-repos-stack.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { SourceInfrastructureStack } from '../lib/source/source-infrastructure-stack.js';

const app = new cdk.App();
const liveContext = readLiveContext();
const resolved = resolveConfig(config, liveContext?.generated ?? generated, { allowMissingGenerated: true });
const { rootId, usedPlaceholder } = selectRootId(resolved.generated);
// Offline synth uses a placeholder root; real deploys pass the discovered ID.
// Plan-02 deploy paths must run `pnpm org-forge:preflight` first and abort
// pre-change on failure — never deploy a placeholder-root template.
if (usedPlaceholder) {
  console.warn('warning: synthesizing with placeholder root ID (undiscovered organization): deploy forbidden');
}
const homeRegion = resolved.input.homeRegion;
const orgInfraId = resolved.generated?.accountIds.orgInfra ?? '';
const sourceId = resolved.generated?.accountIds.source ?? '';
const busArn = `arn:aws:events:${homeRegion}:${orgInfraId}:event-bus/org-forge-org-bus`;
const artifactBucketName = organizationArtifactBucketName(resolved.input.organizationName);

new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', {
  config: resolved.input,
  rootId,
  terminationProtection: true,
});
new SourceInfrastructureStack(app, 'SourceInfrastructureStack', {
  organizationName: resolved.input.organizationName,
  orgInfraEventBusArn: busArn,
  orgInfraAccountId: orgInfraId,
  artifactBucketArn: `arn:aws:s3:::${artifactBucketName}`,
  orgInfraRegion: homeRegion,
});
new OrganizationPipelineStack(app, 'OrganizationPipelineStack', {
  gitReadRoleArn: `arn:aws:iam::${sourceId}:role/OrgForgeGitReadRole`,
  repositoryArn: `arn:aws:codecommit:${homeRegion}:${sourceId}:organization`,
  sourceAccountId: sourceId,
  managementAccountId: resolved.generated?.managementAccountId ?? '',
  organizationName: resolved.input.organizationName,
  artifactBucketName,
  busName: 'org-forge-org-bus',
});
new MemberBaselineStack(app, 'MemberBaselineStack', {
  orgInfraAccountId: orgInfraId,
  buildRoleArnsByProject: orgInfraId
    ? Object.fromEntries(resolved.input.projects.map((p) => [p.key, projectBuildRoleArns(p, orgInfraId, homeRegion)]))
    : undefined,
  imagesAccountId: resolved.generated?.accountIds.images ?? '',
  imagesRegion: homeRegion,
});
new OrgForgeBillingStack(app, 'OrgForgeBillingStack', {
  alertEmails: resolved.input.billing.alertEmails,
  thresholdsUsd: resolved.input.billing.monthlyThresholdsUsd,
});

// Member-side stacks need discovered account IDs; offline placeholder synth
// keeps only the four control-plane stacks above.
const discovered = resolved.generated && resolved.generated.accountIds.orgInfra !== '' ? resolved.generated : null;
if (discovered) {
  const deployment = liveContext ? buildDeploymentManifest({ config: resolved.input, context: liveContext,
    previous: liveContext.inventory.manifest.targets ?? [] }) : undefined;
  const targets = deployment?.targets ?? desiredMemberTargets({ config: resolved.input, generated: discovered });
  const selected = (stackName: string) => targets.some((t) => t.stackName === stackName && t.action === 'deploy' && t.kind === 'member');
  const pipelineProjects = resolved.input.projects.filter((p) => selected(projectPipelineStackName(p.key)));
  const imageProjects = resolved.input.projects.filter((p) => Object.keys(discovered.accountIds.projects?.[p.key] ?? {}).length > 0);
  if (selected(DELEGATED_ACCESS_STACK) && !app.node.tryGetContext('orgForgeBootstrap')) {
    composeDelegatedAccess(app, { config: resolved.input, generated: discovered });
  }

  if (selected(CENTRAL_STACK)) {
    new CentralDomainStack(app, 'CentralDomainStack', {
      parentDomains: resolved.input.dns.parentDomains,
    });
  }

  if (selected(APP_REPOS_STACK)) new AppReposStack(app, APP_REPOS_STACK, {
    projects: pipelineProjects.map((p) => ({ key: p.key, repository: p.repository })),
    orgInfraAccountId: orgInfraId,
    pipelineRoleArns: Object.fromEntries(
      pipelineProjects
        .filter((p) => typeof p.repository === 'string')
        .map((p) => [p.repository as string, `arn:aws:iam::${orgInfraId}:role/${projectPipelineRoleName(p.key)}`]),
    ),
    orgInfraEventBusArn: busArn,
    organizationName: resolved.input.organizationName,
    orgInfraRegion: homeRegion,
  });
  if (selected(IMAGES_STACK)) new ImagesStack(app, IMAGES_STACK, {
    projectKeys: imageProjects.map((p) => p.key),
    memberAccounts: Object.fromEntries(
      imageProjects.map((p) => [p.key, Object.values(discovered.accountIds.projects?.[p.key] ?? {})]),
    ),
    buildRoleArns: Object.fromEntries(
      imageProjects.map((p) => [p.key, projectBuildRoleArns(p, orgInfraId, homeRegion)]),
    ),
    orgInfraAccountId: orgInfraId,
  });
  for (const project of pipelineProjects) {
    const ids = discovered.accountIds.projects?.[project.key] ?? {};
    new OrgForgeProjectPipelineStack(app, projectPipelineStackName(project.key), {
      project,
      homeRegion,
      accountIds: { ...ids },
      imagesAccountId: discovered.accountIds.images ?? '',
      artifactBucketName: projectArtifactBucketName(resolved.input.organizationName, project.key),
      appRepositoryName: typeof project.repository === 'string' ? project.repository : project.key,
      appRepositoryArn: `arn:aws:codecommit:${homeRegion}:${sourceId}:${typeof project.repository === 'string' ? project.repository : project.key}`,
      appGitReadRoleArn: `arn:aws:iam::${sourceId}:role/${appGitReadRoleName(project.key)}`,
      sourceAccountId: sourceId,
      busName: 'org-forge-org-bus',
    });
  }
}
app.synth();
