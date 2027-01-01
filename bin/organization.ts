import * as cdk from 'aws-cdk-lib';
import generated from '../config/organization.generated.js';
import { loadOrganizationConfig } from '../lib/config/load-organization-config.js';
import { resolveConfig, selectRootId } from '../lib/config/generate.js';
import { readLiveContext } from '../lib/config/live-context.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { buildDeploymentManifest, desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';

const app = new cdk.App();
const liveContext = readLiveContext();
const resolved = resolveConfig(await loadOrganizationConfig(), liveContext?.generated ?? generated, { allowMissingGenerated: true });
const { rootId, usedPlaceholder } = selectRootId(resolved.generated);
if (usedPlaceholder) console.warn('warning: synthesizing with placeholder root ID (undiscovered organization): deploy forbidden');
const discovered = resolved.generated?.accountIds.orgInfra ? resolved.generated : null;
const bootstrapOnly = !!app.node.tryGetContext('orgForgeBootstrap');
const scope = app.node.tryGetContext('orgForgeScope') ?? (bootstrapOnly || !discovered ? 'management' : 'all');
if (!['management', 'all'].includes(scope)) throw new Error('orgForgeScope must be management or all');
if (scope === 'all' && !discovered) throw new Error('member/pipeline synthesis requires complete discovered account context');
if (!discovered) console.warn('management-only preview: member/pipeline synthesis requires discovered account context');
const deployment = liveContext ? buildDeploymentManifest({ config: resolved.input, context: liveContext,
  previous: liveContext.inventory.manifest.targets ?? [] }) : undefined;
const targets = deployment?.targets ?? (discovered ? desiredMemberTargets({ config: resolved.input, generated: discovered }) : undefined);

new OrgForgeBootstrapStack(app, 'OrgForgeBootstrapStack', { config: resolved.input, rootId, terminationProtection: true });
if (scope === 'all' && !bootstrapOnly) composeMemberStacks(app, { config: resolved.input, generated: discovered!, targets,
  active: liveContext?.active, installationId: liveContext?.inventory.manifest.installation.installationId, context: liveContext,
});
new OrgForgeBillingStack(app, 'OrgForgeBillingStack', { alertEmails: resolved.input.billing.alertEmails,
  thresholdsUsd: resolved.input.billing.monthlyThresholdsUsd });
app.synth();
