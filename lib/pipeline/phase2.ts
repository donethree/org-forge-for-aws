import { App } from 'aws-cdk-lib';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { ensureAdoptedAttachment, verifyAdoptedContent } from '../access/deploy-access.js';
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
import { defaultSynthStacks, ownershipTemplate, type Phase2TopologyStack } from './phase2-templates.js';
import { prepareDiagnosticsOwnership, requireDiagnosticsArn, validateDiagnosticsIdentity } from '../access/diagnostics-ownership.js';
import type { DiagnosticsLogScope } from '../access/diagnostics-log-scope.js';
import { projectStackName } from '../config/names.js';
import { projectAccessAlias, projectEnvironments, selectNewProjectAccessKeys, verifyProjectEnrollment } from '../project-access/plan.js';
import { verifyProjectAccessAliases, type ProjectAccessOwners } from '../project-access/model.cjs';
import { hasOptionalScps } from '../policies/apply.js';
import { legacyScpId, projectLegacyScps } from '../policies/native-policy-state.js';
import { LEGACY_SCP_STACK } from '../policies/scp-names.js';
export { defaultSynthStacks, type Phase2TopologyStack } from './phase2-templates.js';
export { managementOwnedSets } from '../access/diagnostics-ownership.js';
export { applyDeploymentManifest, type DeploymentApplyDeps } from './apply-deployment.js';

export interface Phase2Deps {
  projectPipelineLogs?(config: OrganizationConfig, context: LiveContext): Promise<DiagnosticsLogScope[]>;
  preflight(config: OrganizationConfig): Promise<PreflightResult>;
  loadInventory(): Promise<InventorySnapshot>;
  persistInventory(next: InventoryManifest): Promise<void>;
  deployInventoryStack: InventoryTopologyDeps['deploy'];
  discover(): Promise<{ organizationId: string; rootId: string; instances: { instanceArn: string; identityStoreId: string }[] }>;
  readProjectAccessOwners?(identityCenter: { instanceArn: string; identityStoreId: string }): Promise<ProjectAccessOwners>;
  persist(context: LiveContext): Promise<void>;
  /** Export only after final native readiness succeeds; never use this in synth checkpoints. */
  publishVerifiedContext?(context: LiveContext): Promise<void>;
  /** Returns verified native policy state before any generic topology or deployment writes. */
  prepareScps?(config: OrganizationConfig, baseline: CfnTemplate, inventory: InventorySnapshot): Promise<InventorySnapshot>;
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
  const ownedKeys = new Set(selectNewProjectAccessKeys(initial, config.projects.map(({ key }) => key)));
  for (const { key } of config.projects) {
    const name = projectStackName(key);
    const registration = initial.manifest.stacks[name];
    // An owned OU-only project already exists for topology, but has no grants.
    if (registration?.state === 'owned' && !registration.accountKeys.length && initial.stacks[name]) ownedKeys.add(key);
  }
  verifyProjectEnrollment(config, ownedKeys);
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
  const aliases = config.identity.enabled ? config.projects.flatMap((project) => {
    if (!projectEnvironments(project).some((env) => env.enabled)) return [];
    const alias = projectAccessAlias(project);
    return alias ? [{ key: project.key, alias }] : [];
  }) : [];
  if (aliases.length) {
    if (discovery.instances.length !== 1 || !identityCenter.instanceArn || !identityCenter.identityStoreId) {
      throw new Error('one live Identity Center instance and store is required before project access enrollment');
    }
    if (!deps.readProjectAccessOwners) throw new Error('project access alias ownership reader is not wired');
    let owners: ProjectAccessOwners;
    try { owners = await deps.readProjectAccessOwners(identityCenter); }
    catch (cause) { throw new Error('could not verify project access alias ownership (no changes were made)', { cause }); }
    verifyProjectAccessAliases(initial.manifest.installation.installationId, aliases, owners);
  }
  await validateDiagnosticsIdentity({ config, context: initialContext, identityCenter, readGroups: async () => {
    const target = initial.manifest.targets?.find((t) => t.stackName === DELEGATED_ACCESS_STACK);
    if (!target) return null;
    const native = await deps.deployment.readTarget(target);
    if (!native && initial.manifest.targetStates?.[target.key]?.state === 'owned') throw new Error('native identity group ownership is missing');
    return native;
  } });
  const registered = config.projects.some((p) => p.pipelineDiagnostics?.pipelines.length);
  if (registered && !deps.projectPipelineLogs) throw new Error('registered project pipeline log discovery is not wired');
  const projectLogs = registered ? await deps.projectPipelineLogs!(config, initialContext) : [];
  const diagnostics = await prepareDiagnosticsOwnership({ config, context: initialContext, identityCenter, projectLogs,
    readPipeline: async () => {
      const target = control.targets.find((t) => t.stackName === 'OrganizationPipelineStack');
      return target ? deps.deployment.readTarget(target) : null;
    } });
  const ownership = ownershipTemplate(config, identityCenter, diagnostics, initial.stacks[MGMT_OWNERSHIP_STACK]);
  const extras = [...input.extraManagementStacks, ...(ownership ? [ownership] : [])];
  const allowed = new Map([['OrgForgeBillingStack', 'AWS::Budgets::Budget'], ['OrgForgePoliciesStack', 'AWS::Organizations::Policy'], [MGMT_OWNERSHIP_STACK, 'AWS::SSO::PermissionSet']]);
  const extraTemplates = Object.fromEntries(extras.map((s) => {
    const template = JSON.parse(s.templateBody) as CfnTemplate; template.Resources ??= {};
    if (!allowed.has(s.stackName) || Object.values(template.Resources).some((r) => r.Type !== allowed.get(s.stackName))) throw new Error('unsupported management template resources');
    return [s.stackName, template];
  }));
  if (!extraTemplates.OrgForgeBillingStack || !extraTemplates.OrgForgePoliciesStack) throw new Error('native billing/policy template wiring is required');
  if (!Object.keys(extraTemplates.OrgForgeBillingStack.Resources).length || !input.adoptedPolicyId && !Object.keys(extraTemplates.OrgForgePoliciesStack.Resources).length) throw new Error('unexpected empty management template');
  if (Object.values(extraTemplates[LEGACY_SCP_STACK].Resources).some(legacyScpId)) throw new Error('optional SCPs cannot enter the ordinary policy template');
  if (hasOptionalScps(config, initial) && !deps.prepareScps) throw new Error('optional SCP reconciliation wiring is required');
  const policyInventory = await deps.prepareScps?.(config, extraTemplates[LEGACY_SCP_STACK], initial) ?? initial;
  const frozen = policyInventory.stacks[LEGACY_SCP_STACK];
  extraTemplates[LEGACY_SCP_STACK] = projectLegacyScps(extraTemplates[LEGACY_SCP_STACK], undefined, frozen);
  const hasFrozenScps = Object.values(frozen?.template.Resources ?? {}).some(legacyScpId);
  if (hasFrozenScps) {
    // Avoid even a generic stack update (including metadata differences) after
    // the optional reconciler has pinned the native resources and baseline.
    extraTemplates[LEGACY_SCP_STACK] = frozen.template;
  }
  const inventory = await applyInventoryTopology({ loadInventory: deps.loadInventory, persistInventory: deps.persistInventory, deploy: deps.deployInventoryStack,
    readStack(stackName) {
      const { managementAccountId: accountId, homeRegion: region } = initial.manifest.installation;
      return deps.deployment.readTarget({ key: `management/${accountId}/${region}/${stackName}`, kind: 'management',
        accountId, region, stackName, action: 'deploy', purpose: 'inventory', updateOwner: 'foundation' });
    },
    synthesize(live) {
      if (hasFrozenScps && (!live.stacks[LEGACY_SCP_STACK] || live.stacks[LEGACY_SCP_STACK].stackId !== frozen.stackId ||
          templateFingerprint(live.stacks[LEGACY_SCP_STACK].template) !== templateFingerprint(frozen.template))) throw new Error('frozen native SCP template changed before topology');
      const fresh = Object.fromEntries(defaultSynthStacks(new App({ context: { '@aws-cdk/core:versionReporting': false } }), config, initialContext.generated.ouIds)
        .map((s) => { const template = JSON.parse(s.templateBody); template.Resources ??= {}; return [s.stackName, template]; }));
      const desired = reconcileTopology({ config, inventory: live, freshTemplates: fresh });
      for (const [name, template] of Object.entries(extraTemplates)) if (Object.keys(template.Resources).length) desired.templates[name] = template;
      return desired;
    },
  });
  let context = contextOf(inventory, identityCenter);
  requireDiagnosticsArn(config, context.generated);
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
  await deps.publishVerifiedContext?.(context);
  return context.generated;
}
