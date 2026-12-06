import { isDeepStrictEqual } from 'node:util';
import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import { generatedFromInventory, type LiveContext } from '../config/live-context.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type InventorySnapshot } from '../inventory/types.js';
import { persistManifest } from '../inventory/manifest.js';
import { projectStackName } from '../management/org-forge-project-stack.js';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK, MEMBER_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { activeRepositoryProjects, APP_REPOS_STACK, CENTRAL_STACK, shouldProvisionCentralZone } from './target-selection.js';
import { deploymentTargetSchema, isLegacyProjectDeliveryTarget, type DeploymentTarget } from './deployment-target.js';
import { isAccountArchived } from '../lifecycle/retirement-state.js';
export type { DeploymentTarget } from './deployment-target.js';

export interface DeploymentManifest {
  installationId: string;
  targets: DeploymentTarget[];
  identityWork: 'none' | 'manage' | 'cleanup';
}

function target(kind: DeploymentTarget['kind'], accountId: string, region: string, stackName: string,
  purpose: DeploymentTarget['purpose'], projectKey?: string): DeploymentTarget {
  return deploymentTargetSchema.parse({ key: `${kind}/${accountId}/${region}/${stackName}`, kind, accountId, region, stackName,
    action: 'deploy', purpose, updateOwner: purpose === 'pipeline' ? 'cdk-self-mutation' : 'foundation', ...(projectKey ? { projectKey } : {}) });
}

/** Shared active selection for composer, deployment and later readiness checks. */
export function desiredMemberTargets(input: { config: OrganizationConfig; generated: GeneratedConfig }): DeploymentTarget[] {
  const { config, generated } = input;
  const { orgInfra, source, dns } = generated.accountIds;
  const region = config.homeRegion;
  const targets = [target('member', orgInfra, region, 'OrganizationSourceStack', 'source'),
    target('member', orgInfra, region, 'OrganizationPipelineStack', 'pipeline')];
  if (config.identity.enabled) targets.push(
    target('member', orgInfra, region, DELEGATED_ACCESS_STACK, 'identity-resources'),
    target('member', orgInfra, region, MEMBER_ASSIGNMENTS_STACK, 'assignments'),
  );
  if (shouldProvisionCentralZone(input)) targets.push(target('member', dns!, region, CENTRAL_STACK, 'dns'));
  const projects = activeRepositoryProjects(config, generated);
  if (projects.length) targets.push(target('member', source, region, APP_REPOS_STACK, 'source'));
  return targets;
}

export function buildDeploymentManifest(input: { config: OrganizationConfig; context: LiveContext; previous: DeploymentTarget[] }): DeploymentManifest {
  const { config, context } = input;
  const inventory = context.inventory;
  const active = selectActiveAccounts(config, inventory);
  const ordered = (items: typeof active) => [...items].sort((a, b) => a.key.localeCompare(b.key));
  if (!isDeepStrictEqual(ordered(active), ordered(context.active))) throw new Error('live context activation disagrees with current config');
  const generated = generatedFromInventory({ config, inventory, identityCenter: context.generated.identityCenter });
  const installation = inventory.manifest.installation;
  const targets: DeploymentTarget[] = [];
  const inventoryStacks = new Set([ROOT_INVENTORY_STACK, ...Object.values(inventory.accounts).map((a) => a.stackName),
    ...config.projects.map((p) => Object.values(inventory.accounts).find((a) => a.projectKey === p.key)?.stackName ?? projectStackName(p.key)),
    ...(config.foundation.dns.enabled ? ['OrgForgeFoundationStack'] : [])]);
  for (const stack of inventoryStacks) targets.push(target('management', installation.managementAccountId, config.homeRegion, stack, 'inventory'));
  targets.push(target('management', installation.managementAccountId, config.homeRegion, 'OrgForgePoliciesStack', 'policy'),
    target('management', installation.managementAccountId, config.homeRegion, 'OrgForgeBillingStack', 'billing'));
  if (config.identity.enabled) targets.push(target('management', installation.managementAccountId, config.homeRegion, MGMT_OWNERSHIP_STACK, 'identity-resources'),
    target('management', installation.managementAccountId, config.homeRegion, MGMT_ASSIGNMENTS_STACK, 'assignments'));
  for (const account of active) {
    // The organization pipeline's own toolkit is platform-provisioned in org-infra.
    // Project accounts bootstrap their own CDK; the admin-run first install covers it.
    if (account.key === 'foundation/org-infra') {
      for (const region of account.regions) targets.push(target('bootstrap', account.accountId, region, 'CDKToolkit', 'baseline'));
    }
    if (!['foundation/org-infra', 'foundation/source'].includes(account.key)) {
      targets.push(target('member', account.accountId, config.homeRegion, 'MemberBaselineStack', 'baseline', account.projectKey));
    }
  }
  targets.push(...desiredMemberTargets({ config, generated }));
  const selected = new Map(targets.map((t) => [t.key, t]));
  for (const raw of input.previous) {
    const old = deploymentTargetSchema.parse(raw);
    if (isAccountArchived(inventory, old.accountId)) continue;
    if (selected.has(old.key)) continue;
    // Only an independently approved source-first cutover may change legacy trust.
    const action = isLegacyProjectDeliveryTarget(old) ? 'preserve' : old.purpose === 'assignments' ? 'delete'
      : ['pipeline', 'source'].includes(old.purpose) || old.purpose === 'baseline' && old.kind === 'member' ? 'deactivate' : 'preserve';
    selected.set(old.key, { ...old, action });
  }
  const result = [...selected.values()];
  // Reuse the inventory authority contract to reject foreign account/kind and
  // unsafe deletion records, even if supplied by an unsupported caller.
  // Validate desired coordinates, not a fictitious applied journal. A recorded
  // deletion still belongs to the old delete action until its waiter finishes,
  // even when the next desired action is deploy (reenable).
  const history = (inventory.manifest.targets ?? []).filter((t) => isAccountArchived(inventory, t.accountId) && !selected.has(t.key));
  const retirementKeys = new Set(Object.values(inventory.manifest.retirements ?? {}).flatMap((r) => Object.keys(r.targets)));
  parseInventoryManifest({ ...inventory.manifest, accounts: inventory.accounts, targets: [...result, ...history],
    targetStates: Object.fromEntries(Object.entries(inventory.manifest.targetStates ?? {}).filter(([key]) => retirementKeys.has(key))),
    stacks: Object.fromEntries(Object.entries(inventory.manifest.stacks).filter(([, state]) => state.state !== 'deleting')) });
  return { installationId: installation.installationId, targets: result,
    identityWork: config.identity.enabled ? 'manage' : result.some((t) => t.purpose === 'assignments' && t.action === 'delete') ? 'cleanup' : 'none' };
}

export async function persistDeploymentManifest(deps: Parameters<typeof persistManifest>[0], input: {
  inventory: InventorySnapshot; deployment: DeploymentManifest; expectedFingerprint: string;
}): Promise<void> {
  if (input.inventory.manifest.installation.installationId !== input.deployment.installationId) throw new Error('deployment installation identity mismatch');
  const previous = input.inventory.manifest.targets ?? [];
  const legacy = previous.filter(isLegacyProjectDeliveryTarget);
  const ordinary = input.deployment.targets.filter((t) => !isLegacyProjectDeliveryTarget(t));
  for (const target of input.deployment.targets.filter(isLegacyProjectDeliveryTarget)) {
    if (target.action !== 'preserve' || !legacy.some((old) => old.key === target.key)) {
      throw new Error(`legacy project delivery target requires an approved source-first cutover: ${target.key}`);
    }
  }
  await persistManifest(deps, input.expectedFingerprint, parseInventoryManifest({ ...input.inventory.manifest,
    accounts: input.inventory.accounts, targets: [...ordinary, ...legacy,
      ...previous.filter((t) => !isLegacyProjectDeliveryTarget(t) && isAccountArchived(input.inventory, t.accountId) && !ordinary.some((next) => next.key === t.key))] }));
}
