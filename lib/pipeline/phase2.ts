import { App, type Stack } from 'aws-cdk-lib';
import { OrgForgeProjectStack, projectStackName } from '../management/org-forge-project-stack.js';
import { OrgForgeFoundationStack } from '../management/org-forge-foundation-stack.js';
import { OrgForgeAccessResourcesStack } from '../access/access-stack.js';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { MANAGEMENT_PERMISSION_SET } from '../access/resolve-access.js';
import { ensureAdoptedAttachment, verifyAdoptedContent } from '../access/deploy-access.js';
import { managementSynthesizer } from '../management/management-synthesizer.js';
import type { GeneratedConfig } from '../config/generate.js';
import { validateOrganizationConfig, type OrganizationConfig } from '../config/schema.js';
import { generatedFromInventory, type LiveContext } from '../config/live-context.js';
import type { PreflightResult } from '../bootstrap/preflight.js';
import { ROOT_INVENTORY_STACK, type CfnTemplate, type InventoryManifest, type InventorySnapshot } from '../inventory/types.js';
import { reconcileTopology, selectActiveAccounts } from '../inventory/reconcile.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { applyInventoryTopology, type InventoryTopologyDeps } from '../inventory/apply-topology.js';
import { buildDeploymentManifest, type DeploymentManifest } from './deployment-manifest.js';
import { applyDeploymentManifest, type DeploymentApplyDeps } from './apply-deployment.js';
import { synthesizeMemberTemplates, synthesizeManagementAssignments } from './member-composition.js';
import type { ReadinessResult } from './readiness.js';
import { verifyManifestStacks } from './verify.js';
export { applyDeploymentManifest, type DeploymentApplyDeps } from './apply-deployment.js';

export interface Phase2TopologyStack { stackName: string; templateBody: string }
export interface Phase2Deps {
  preflight(config: OrganizationConfig): Promise<PreflightResult>;
  loadInventory(): Promise<InventorySnapshot>;
  persistInventory(next: InventoryManifest): Promise<void>;
  deployInventoryStack: InventoryTopologyDeps['deploy'];
  discover(): Promise<{ organizationId: string; rootId: string; instances: { instanceArn: string; identityStoreId: string }[] }>;
  persist(context: LiveContext): Promise<void>;
  deployment: Omit<DeploymentApplyDeps, 'loadInventory' | 'persistInventory'>;
  verifyOrg(manifest: DeploymentManifest, context: LiveContext): Promise<ReadinessResult>;
  describePolicy?: (policyId: string) => Promise<unknown>;
  attachmentOps?: { listTargets(policyId: string): Promise<string[]>; attachPolicy(policyId: string, targetId: string): Promise<void> };
}
export interface Phase2Input {
  config: OrganizationConfig;
  /** Discovery hint only; native identity and activation always win. */
  previous?: GeneratedConfig | null;
  extraManagementStacks: Phase2TopologyStack[];
  adoptedPolicyId?: string;
}

export function defaultSynthStacks(app: App, config: OrganizationConfig, ouIds: { infrastructure: string; applications: string }, inventory?: InventorySnapshot): Phase2TopologyStack[] {
  const stacks: Stack[] = [new OrgForgeFoundationStack(app, 'OrgForgeFoundationStack', { config, infrastructureOuId: ouIds.infrastructure }),
    ...config.projects.map((project) => new OrgForgeProjectStack(app, projectStackName(project.key), { project, applicationsOuId: ouIds.applications }))];
  const assembly = app.synth();
  const synthesized = stacks.map((stack) => ({ stackName: stack.stackName, templateBody: JSON.stringify(assembly.getStackArtifact(stack.artifactId).template) }));
  if (!inventory) return synthesized;
  const freshTemplates = Object.fromEntries(synthesized.map((s) => { const template = JSON.parse(s.templateBody); template.Resources ??= {}; return [s.stackName, template]; }));
  return Object.entries(reconcileTopology({ config, inventory, freshTemplates }).templates).map(([stackName, template]) => ({ stackName, templateBody: JSON.stringify(template) }));
}

export function managementOwnedSets(config: OrganizationConfig): Record<string, { sessionHours: number; policies: string[] }> {
  if (!config.identity.enabled) return {};
  const set = config.identity.permissionSets[MANAGEMENT_PERMISSION_SET];
  if (!set) throw new Error(`missing management-owned permission set '${MANAGEMENT_PERMISSION_SET}'`);
  return { [MANAGEMENT_PERMISSION_SET]: set };
}

function ownershipTemplate(config: OrganizationConfig, identityCenter: GeneratedConfig['identityCenter']): Phase2TopologyStack | undefined {
  if (!config.identity.enabled) return undefined;
  if (!identityCenter.instanceArn || !identityCenter.identityStoreId) throw new Error('live Identity Center instance/store is required before topology mutation');
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessResourcesStack(app, MGMT_OWNERSHIP_STACK, { ...identityCenter,
    permissionSets: managementOwnedSets(config), synthesizer: managementSynthesizer() });
  return { stackName: stack.stackName, templateBody: JSON.stringify(app.synth().getStackArtifact(stack.artifactId).template) };
}

/** Native topology first, then per-target lifecycle checkpoints; no Git/generated fallback. */
export async function runPhase2(deps: Phase2Deps, input: Phase2Input): Promise<GeneratedConfig> {
  if (!deps.loadInventory || !deps.persistInventory || !deps.deployInventoryStack || !deps.deployment || !deps.verifyOrg) throw new Error('native inventory/lifecycle wiring is required');
  const config = validateOrganizationConfig(input.config);
  const initial = await deps.loadInventory();
  const contextOf = (inventory: InventorySnapshot, identityCenter: GeneratedConfig['identityCenter']): LiveContext => ({ version: 1, inventory,
    active: selectActiveAccounts(config, inventory), generated: generatedFromInventory({ config, inventory, identityCenter }) });
  const initialContext = contextOf(initial, input.previous?.identityCenter ?? { instanceArn: '', identityStoreId: '' });
  const preflight = await deps.preflight(config);
  if (!preflight.ok) throw new Error(`preflight failed: ${preflight.failures.join('; ')} (no changes were made)`);
  // This reconciler runs from an installed control plane. Detect lost/foreign
  // source or pipeline ownership before changing account topology or policy.
  const control = buildDeploymentManifest({ config, context: initialContext, previous: initial.manifest.targets ?? [] });
  control.targets = control.targets.filter((t) => ['OrganizationSourceStack', 'OrganizationPipelineStack'].includes(t.stackName));
  for (const target of control.targets) {
    const recorded = initial.manifest.targets?.find((t) => t.key === target.key);
    if (!recorded || recorded.updateOwner !== target.updateOwner || initial.manifest.targetStates?.[target.key]?.state !== 'owned') {
      throw new Error(`control-plane native ownership is not installed for ${target.key}: inspect bootstrap intent before reconciliation`);
    }
  }
  const presence = await verifyManifestStacks(deps.deployment, control);
  if (!presence.ok) throw new Error(`control-plane native preflight failed: ${presence.failures.join('; ')}`);
  if (input.adoptedPolicyId) {
    if (!deps.describePolicy || !deps.attachmentOps) throw new Error('adopted policy wiring incomplete');
    verifyAdoptedContent(await deps.describePolicy(input.adoptedPolicyId));
  }
  const discovery = await deps.discover();
  if (discovery.organizationId !== initial.manifest.installation.organizationId || discovery.rootId !== initialContext.generated.rootId) throw new Error('discovery disagrees with native installation identity');
  const identityCenter = discovery.instances[0] ?? initialContext.generated.identityCenter;
  const ownership = ownershipTemplate(config, identityCenter);
  const extras = [...input.extraManagementStacks, ...(ownership ? [ownership] : [])];
  const allowed = new Map([['OrgForgeBillingStack', 'AWS::Budgets::Budget'], ['OrgForgePoliciesStack', 'AWS::Organizations::Policy'], [MGMT_OWNERSHIP_STACK, 'AWS::SSO::PermissionSet']]);
  const extraTemplates = Object.fromEntries(extras.map((s) => {
    const template = JSON.parse(s.templateBody) as CfnTemplate; template.Resources ??= {};
    if (!allowed.has(s.stackName) || Object.values(template.Resources).some((r) => r.Type !== allowed.get(s.stackName))) throw new Error('unsupported management template resources');
    return [s.stackName, template];
  }));
  if (!extraTemplates.OrgForgeBillingStack || !extraTemplates.OrgForgePoliciesStack) throw new Error('native billing/policy template wiring is required');
  if (!Object.keys(extraTemplates.OrgForgeBillingStack.Resources).length || !input.adoptedPolicyId && !Object.keys(extraTemplates.OrgForgePoliciesStack.Resources).length) throw new Error('unexpected empty management template');
  const inventory = await applyInventoryTopology({ loadInventory: deps.loadInventory, persistInventory: deps.persistInventory, deploy: deps.deployInventoryStack,
    readStack(stackName) {
      const { managementAccountId: accountId, homeRegion: region } = initial.manifest.installation;
      return deps.deployment.readTarget({ key: `management/${accountId}/${region}/${stackName}`, kind: 'management',
        accountId, region, stackName, action: 'deploy', purpose: 'inventory', updateOwner: 'foundation' });
    },
    synthesize(live) {
      const fresh = Object.fromEntries(defaultSynthStacks(new App({ context: { '@aws-cdk/core:versionReporting': false } }), config, initialContext.generated.ouIds)
        .map((s) => { const template = JSON.parse(s.templateBody); template.Resources ??= {}; return [s.stackName, template]; }));
      const desired = reconcileTopology({ config, inventory: live, freshTemplates: fresh });
      for (const [name, template] of Object.entries(extraTemplates)) if (Object.keys(template.Resources).length) desired.templates[name] = template;
      return desired;
    },
  });
  let context = contextOf(inventory, identityCenter);
  await deps.persist(context);
  const manifest = buildDeploymentManifest({ config, context, previous: inventory.manifest.targets ?? [] });
  const members = synthesizeMemberTemplates({ config, context, manifest });
  const freshTemplates = { ...members, ...Object.fromEntries(manifest.targets.filter((t) => t.kind === 'management' && extraTemplates[t.stackName])
    .map((t) => [t.key, extraTemplates[t.stackName]])) };
  // Assignment-only management templates need the delegated groups' native
  // IDs. Their deployment is a second checkpointed wave, never a set fallback.
  const managementAssignments = manifest.targets.find((t) => t.stackName === MGMT_ASSIGNMENTS_STACK && t.action === 'deploy');
  const firstWave = { ...manifest, targets: manifest.targets.filter((t) => t.key !== managementAssignments?.key) };
  let effective = await applyDeploymentManifest({ ...deps.deployment, loadInventory: deps.loadInventory, persistInventory: deps.persistInventory },
    { manifest: firstWave, freshTemplates, expectedRootFingerprint: templateFingerprint(inventory.stacks[ROOT_INVENTORY_STACK].template) });
  context = contextOf(await deps.loadInventory(), identityCenter);
  if (managementAssignments) {
    const groupsTarget = effective.targets.find((t) => t.stackName === DELEGATED_ACCESS_STACK && t.action === 'deploy');
    const groups = groupsTarget && await deps.deployment.readTarget(groupsTarget);
    if (!groups) throw new Error('delegated group ownership is missing after resource deployment');
    const template = synthesizeManagementAssignments({ config, context, groupOutputs: groups.outputs })!;
    const second = await applyDeploymentManifest({ ...deps.deployment, loadInventory: deps.loadInventory, persistInventory: deps.persistInventory },
      { manifest: { ...manifest, targets: [managementAssignments] }, freshTemplates: { [managementAssignments.key]: template },
      expectedRootFingerprint: templateFingerprint(context.inventory.stacks[ROOT_INVENTORY_STACK].template) });
    effective = { ...effective, targets: [...effective.targets, ...second.targets] };
    context = contextOf(await deps.loadInventory(), identityCenter);
  }
  if (input.adoptedPolicyId) {
    verifyAdoptedContent(await deps.describePolicy!(input.adoptedPolicyId));
    await ensureAdoptedAttachment(deps.attachmentOps!, { policyId: input.adoptedPolicyId, rootId: context.generated.rootId });
  }
  await deps.persist(context);
  const verdict = await deps.verifyOrg(effective, context);
  if (verdict.layer !== 'deployed-structure' || !verdict.unverified.length) throw new Error('readiness must explicitly separate deployed structure from unverified live acceptance');
  if (!verdict.ok) throw new Error(`control-plane structural verification failed: ${verdict.checks.filter((c) => c.status === 'failed').map((c) => `${c.targetKey}: ${c.detail}`).join('; ')}`);
  return context.generated;
}
