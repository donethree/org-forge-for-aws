import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { OrganizationPipelineStack } from '../lib/infrastructure/organization-pipeline-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { OrgForgeAccessStack } from '../lib/access/access-stack.js';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import { CentralDomainStack } from '../lib/dns/central-domain-stack.js';
import { ProjectChildZoneStack } from '../lib/dns/project-child-zone-stack.js';
import { planDnsDeploys } from '../lib/dns/plan-dns.js';
import { ImagesStack } from '../lib/images/images-stack.js';
import { OrgForgeProjectPipelineStack } from '../lib/infrastructure/project-pipeline-stack.js';
import { projectPipelineRoleName } from '../lib/infrastructure/project-pipeline-stack.js';
import { childContextKeys, childZoneStackName, projectPipelineStackName } from '../lib/pipeline/member-targets.js';
import { AppReposStack, appGitReadRoleName } from '../lib/source/app-repos-stack.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { SourceInfrastructureStack } from '../lib/source/source-infrastructure-stack.js';

const app = new cdk.App();
const resolved = resolveConfig(config, generated, { allowMissingGenerated: true });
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

new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', {
  config: resolved.input,
  rootId,
  terminationProtection: true,
});
new SourceInfrastructureStack(app, 'SourceInfrastructureStack', {
  organizationName: resolved.input.organizationName,
  orgInfraEventBusArn: busArn,
  orgInfraAccountId: orgInfraId,
});
new OrganizationPipelineStack(app, 'OrganizationPipelineStack', {
  gitReadRoleArn: `arn:aws:iam::${sourceId}:role/OrgForgeGitReadRole`,
  repositoryArn: `arn:aws:codecommit:${homeRegion}:${sourceId}:organization`,
  sourceAccountId: sourceId,
});
new MemberBaselineStack(app, 'MemberBaselineStack', {
  orgInfraAccountId: orgInfraId,
  trustedRoleArns: orgInfraId
    ? [
        `arn:aws:iam::${orgInfraId}:role/OrgForgePipelineRole`,
        ...resolved.input.projects.map((p) => `arn:aws:iam::${orgInfraId}:role/${projectPipelineRoleName(p.key)}`),
      ]
    : undefined,
});
new OrgForgeBillingStack(app, 'OrgForgeBillingStack', {
  alertEmails: resolved.input.billing.alertEmails,
  thresholdsUsd: resolved.input.billing.monthlyThresholdsUsd,
});

// Member-side stacks need discovered account IDs; offline placeholder synth
// keeps only the four control-plane stacks above.
const discovered = resolved.generated && resolved.generated.accountIds.orgInfra !== '' ? resolved.generated : null;
if (discovered) {
  const memberAssignments = resolveAccessAssignments({ config: resolved.input, generated: discovered }).member;
  new OrgForgeAccessStack(app, 'OrgForgeAccessStack', {
    instanceArn: discovered.identityCenter.instanceArn,
    identityStoreId: discovered.identityCenter.identityStoreId,
    permissionSets: resolved.input.identity.permissionSets,
    groups: resolved.input.identity.groups,
    assignments: memberAssignments.map((a) => ({ group: a.group, permissionSet: a.permissionSet, targetAccountId: a.accountId })),
    scopeTag: 'delegated',
  });

  const dnsPlan = planDnsDeploys({ config: resolved.input, generated: discovered });
  if (dnsPlan.central && discovered.accountIds.dns) {
    for (const warning of dnsPlan.warnings) {
      console.warn(`warning: ${warning}`);
    }
    new CentralDomainStack(app, 'CentralDomainStack', {
      parentDomains: dnsPlan.central.parentDomains,
      delegations: dnsPlan.central.delegations,
      childRoleArns: Object.fromEntries(
        dnsPlan.central.delegations.map((d) => [d.zoneName, `arn:aws:iam::${d.childAccountId}:role/OrgForgeMemberDeployRole`]),
      ),
      aliases: dnsPlan.aliases,
    });
    for (const child of dnsPlan.children) {
      const envLabel = child.zoneName.split('.')[0];
      const projectKey = child.zoneName.split('.')[1];
      const stackName = childZoneStackName(envLabel, projectKey);
      const keys = childContextKeys(stackName);
      new ProjectChildZoneStack(app, stackName, {
        zoneName: child.zoneName,
        parentHostedZoneId: (app.node.tryGetContext(keys.parentZoneIdKey) as string | undefined) ?? '',
        delegationRoleArn: (app.node.tryGetContext(keys.delegationRoleArnKey) as string | undefined) ?? '',
      });
    }
  }

  new AppReposStack(app, 'AppReposStack', {
    projects: resolved.input.projects.map((p) => ({ key: p.key, repository: p.repository })),
    orgInfraAccountId: orgInfraId,
    pipelineRoleArns: Object.fromEntries(
      resolved.input.projects
        .filter((p) => typeof p.repository === 'string')
        .map((p) => [p.repository as string, `arn:aws:iam::${orgInfraId}:role/${projectPipelineRoleName(p.key)}`]),
    ),
  });
  new ImagesStack(app, 'ImagesStack', {
    projectKeys: resolved.input.projects.map((p) => p.key),
  });
  for (const project of resolved.input.projects) {
    const ids = discovered.accountIds.projects?.[project.key] ?? {};
    new OrgForgeProjectPipelineStack(app, projectPipelineStackName(project.key), {
      project,
      homeRegion,
      accountIds: { ...ids },
      appRepositoryName: typeof project.repository === 'string' ? project.repository : project.key,
      appRepositoryArn: `arn:aws:codecommit:${homeRegion}:${sourceId}:${typeof project.repository === 'string' ? project.repository : project.key}`,
      appGitReadRoleArn: `arn:aws:iam::${sourceId}:role/${appGitReadRoleName(project.key)}`,
    });
  }
}
app.synth();
