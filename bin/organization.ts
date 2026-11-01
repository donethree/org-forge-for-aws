import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import config from '../config/organization.config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { readLiveContext } from '../lib/config/live-context.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { buildDeploymentManifest, desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';

const app = new cdk.App();
const liveContext = readLiveContext();
const resolved = resolveConfig(config, liveContext?.generated ?? generated, { allowMissingGenerated: true });
const { rootId, usedPlaceholder } = selectRootId(resolved.generated);
if (usedPlaceholder) console.warn('warning: synthesizing with placeholder root ID (undiscovered organization): deploy forbidden');
const homeRegion = resolved.input.homeRegion;
const discovered = resolved.generated?.accountIds.orgInfra ? resolved.generated : null;
const deployment = liveContext ? buildDeploymentManifest({ config: resolved.input, context: liveContext,
  previous: liveContext.inventory.manifest.targets ?? [] }) : undefined;
const targets = deployment?.targets ?? (discovered ? desiredMemberTargets({ config: resolved.input, generated: discovered }) : undefined);

new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', { config: resolved.input, rootId, terminationProtection: true });
composeMemberStacks(app, { config: resolved.input, generated: resolved.generated ?? generated, targets,
  active: liveContext?.active, installationId: liveContext?.inventory.manifest.installation.installationId,
  bootstrapOnly: !!app.node.tryGetContext('orgForgeBootstrap') });
new MemberBaselineStack(app, 'MemberBaselineStack', {
  initializationMode: app.node.tryGetContext('initializationMode') ?? 'foundation',
  orgInfraAccountId: resolved.generated?.accountIds.orgInfra ?? '',
});
new OrgForgeBillingStack(app, 'OrgForgeBillingStack', { alertEmails: resolved.input.billing.alertEmails,
  thresholdsUsd: resolved.input.billing.monthlyThresholdsUsd });
app.synth();
