import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { OrganizationPipelineStack } from '../lib/infrastructure/organization-pipeline-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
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
});
app.synth();
