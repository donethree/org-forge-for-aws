import { App, type Stack } from 'aws-cdk-lib';
import { createHash } from 'node:crypto';
import { projectStackName } from '../management/org-forge-project-stack.js';
import { OrgForgeAccessStack, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK, permissionSetOutputKey } from '../access/access-stack.js';
import { MANAGEMENT_PERMISSION_SET, resolveAccessAssignments } from '../access/resolve-access.js';
import { syncAmiShares, type ShareAmisDeps } from '../images/share-amis.js';
import { ensureAdoptedAttachment, resolveGroupIds, verifyAdoptedContent } from '../access/deploy-access.js';
import { ACCESS_STACK, buildWave1Targets } from './member-targets.js';
import type { MemberDeployTarget } from './deploy-members.js';
import { managementSynthesizer } from '../management/management-synthesizer.js';
import { OrgForgeFoundationStack } from '../management/org-forge-foundation-stack.js';
import { OrgForgeProjectStack } from '../management/org-forge-project-stack.js';
import { rediscoverGenerated } from './rediscover.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { OrganizationConfig } from '../config/schema.js';
import type { PreflightResult } from '../bootstrap/preflight.js';
import type { CfnTemplate, InventoryManifest, InventorySnapshot } from '../inventory/types.js';
import { reconcileTopology } from '../inventory/reconcile.js';
import { generatedFromInventory } from '../config/live-context.js';
import { applyInventoryTopology, type InventoryTopologyDeps } from '../inventory/apply-topology.js';
import type { InitAccountsInput } from './init-accounts.js';

export interface Phase2TopologyStack {
  stackName: string;
  templateBody: string;
}
export interface Phase2Deps {
  preflight(config: unknown): Promise<PreflightResult>;
  checkStable(current: OrganizationConfig): Promise<void>;
  synthStacks(config: OrganizationConfig, ouIds: { infrastructure: string; applications: string }): Phase2TopologyStack[];
  deploy(stacks: Phase2TopologyStack[]): Promise<Record<string, Record<string, string>>>;
  discover(): Promise<{ organizationId: string; rootId: string; instances: { instanceArn: string; identityStoreId: string }[] }>;
  persist(generated: GeneratedConfig): Promise<void>;
  init(input: InitAccountsInput): Promise<unknown>;
  loadInventory?: () => Promise<InventorySnapshot>;
  persistInventory?: (next: InventoryManifest) => Promise<void>;
  deployInventoryStack?: InventoryTopologyDeps['deploy'];
  memberDeploy?: (targets: MemberDeployTarget[]) => Promise<Record<string, string>>;
  memberOutputs?: (targets: { name: string; accountId: string; region: string; stackName: string }[]) => Promise<Record<string, Record<string, string>>>;
  verifyOrg?: (generated: GeneratedConfig) => Promise<{ ok: boolean; failures: string[] }>;
  describePolicy?: (policyId: string) => Promise<unknown>;
  attachmentOps?: { listTargets(policyId: string): Promise<string[]>; attachPolicy(policyId: string, targetId: string): Promise<void> };
  imagesEc2?: (imagesAccountId: string) => Promise<ShareAmisDeps>;
}
export interface Phase2Input {
  config: OrganizationConfig;
  previous: GeneratedConfig | null;
  extraManagementStacks?: Phase2TopologyStack[];
  memberPhase?: boolean;
  adoptedPolicyId?: string;
}

/**
 * Stacks whose presence `verifyOrganization` treats as proof the whole phase
 * is applied: the pre-phase-2 management stacks, both post-phase-2 access
 * stages (ownership runs before wave 1, assignments after), and one project
 * stack per project key. Keep this in lockstep with what runPhase2 actually
 * deploys — verification that names a stack nobody deploys fails every run.
 */
export function expectedTopologyStacks(projectKeys: string[]): string[] {
  return [
    'OrgForgeBootstrapStack',
    'OrgForgeFoundationStack',
    'OrgForgePoliciesStack',
    MGMT_OWNERSHIP_STACK,
    MGMT_ASSIGNMENTS_STACK,
    ...projectKeys.map((key) => projectStackName(key)),
  ];
}

/** In-process synthesis of the management topology templates (no CLI). */
export function defaultSynthStacks(
  app: App,
  config: OrganizationConfig,
  ouIds: { infrastructure: string; applications: string },
  inventory?: InventorySnapshot,
): Phase2TopologyStack[] {
  const stacks: Stack[] = [
    new OrgForgeFoundationStack(app, 'OrgForgeFoundationStack', { config, infrastructureOuId: ouIds.infrastructure }),
    ...config.projects.map(
      (project) => new OrgForgeProjectStack(app, projectStackName(project.key), { project, applicationsOuId: ouIds.applications }),
    ),
  ];
  const assembly = app.synth();
  const synthesized = stacks.map((stack) => {
    const artifact = assembly.getStackArtifact(stack.artifactId);
    return { stackName: stack.stackName, templateBody: JSON.stringify((artifact as { template: unknown }).template) };
  });
  if (!inventory) return synthesized;
  const freshTemplates = Object.fromEntries(synthesized.map((s) => {
    const template = JSON.parse(s.templateBody) as CfnTemplate;
    template.Resources ??= {}; // CDK omits Resources entirely for never-enabled foundation stacks.
    return [s.stackName, template];
  }));
  return Object.entries(reconcileTopology({ config, inventory, freshTemplates }).templates)
    .map(([stackName, template]) => ({ stackName, templateBody: JSON.stringify(template) }));
}

interface IdentityCenterInstance {
  instanceArn: string;
  identityStoreId: string;
}

/**
 * Management-owned permission sets: only the sets used in management
 * assignments (locked convention). AWS forbids delegated admins from
 * modifying sets provisioned in the management account, so ownership of
 * those sets must live with a management deployment.
 */
export function managementOwnedSets(config: OrganizationConfig): Record<string, { sessionHours: number; policies: string[] }> {
  if (!config.identity.enabled) return {};
  const set = config.identity.permissionSets[MANAGEMENT_PERMISSION_SET];
  if (!set) {
    throw new Error(`identity enabled but permission set '${MANAGEMENT_PERMISSION_SET}' (required for management) is missing from config.identity.permissionSets`);
  }
  return { [MANAGEMENT_PERMISSION_SET]: set };
}

/** Synthesize the management-owned permission-set stage (asset-free, direct change sets). */
function buildOwnershipStack(
  config: OrganizationConfig,
  instances: IdentityCenterInstance[],
): Phase2TopologyStack | undefined {
  const ownedSets = managementOwnedSets(config);
  const instance = instances[0];
  if (Object.keys(ownedSets).length === 0 || !instance?.instanceArn) return undefined;
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessStack(app, MGMT_OWNERSHIP_STACK, {
    instanceArn: instance.instanceArn,
    identityStoreId: instance.identityStoreId,
    permissionSets: ownedSets,
    assignments: [],
    scopeTag: 'management',
    synthesizer: managementSynthesizer(),
  });
  const artifact = app.synth().getStackArtifact(stack.artifactId);
  return { stackName: MGMT_OWNERSHIP_STACK, templateBody: JSON.stringify((artifact as { template: unknown }).template) };
}

/** Steady-state topology loop: gates → deploy → rediscover → persist → init. */
export async function runPhase2(deps: Phase2Deps, input: Phase2Input): Promise<GeneratedConfig> {
  const { config } = input;
  const native = !!deps.loadInventory;
  if (native && (!deps.persistInventory || !deps.deployInventoryStack)) throw new Error('native inventory deployment wiring incomplete');
  let previous = input.previous;
  if (deps.loadInventory) previous = generatedFromInventory({ config, inventory: await deps.loadInventory(),
    identityCenter: previous?.identityCenter ?? { instanceArn: '', identityStoreId: '' } });
  const preflight = await deps.preflight(config);
  if (!preflight.ok) {
    throw new Error(`preflight failed: ${preflight.failures.join('; ')} (no changes were made)`);
  }
  if (!native) await deps.checkStable(config);
  if (!previous || previous.managementAccountId === '') {
    throw new Error('no recorded management account: run bootstrap first');
  }
  // Adopted policies are external content: verify they really deny leave and
  // self-close BEFORE the policies stack makes any topology change. A bad
  // candidate aborts the whole run without a single mutation.
  if (input.adoptedPolicyId) {
    if (!deps.describePolicy) {
      throw new Error('adopted baseline wiring incomplete: describePolicy is required to gate adoption');
    }
    verifyAdoptedContent(await deps.describePolicy(input.adoptedPolicyId));
  }
  // Identity Center instance reads are independent of topology state; discover
  // first so the ownership stage can bind the live instance ARN.
  const { organizationId, rootId, instances } = await deps.discover();
  const ownershipStack = buildOwnershipStack(config, instances);
  const extras = [...(input.extraManagementStacks ?? []), ...(ownershipStack ? [ownershipStack] : [])];
  let outputs: Record<string, Record<string, string>>;
  let authoritative: InventorySnapshot | undefined;
  if (native) {
    authoritative = await applyInventoryTopology({
      loadInventory: deps.loadInventory!, persistInventory: deps.persistInventory!, deploy: deps.deployInventoryStack!,
      synthesize(inventory) {
        const freshTemplates = Object.fromEntries(deps.synthStacks(config, previous!.ouIds).map((s) => {
          const t = JSON.parse(s.templateBody) as CfnTemplate; t.Resources ??= {}; return [s.stackName, t];
        }));
        const reconciled = reconcileTopology({ config, inventory, freshTemplates });
        for (const extra of extras) {
          const template = JSON.parse(extra.templateBody) as CfnTemplate;
          if (Object.keys(template.Resources ?? {}).length) reconciled.templates[extra.stackName] = template;
        }
        return reconciled;
      },
    });
    outputs = Object.fromEntries(Object.entries(authoritative.stacks).map(([name, stack]) => [name, stack.outputs]));
  } else {
    outputs = await deps.deploy([...deps.synthStacks(config, previous.ouIds), ...extras]);
  }
  const identityCenter = instances[0] ?? previous.identityCenter;
  const generated = authoritative ? generatedFromInventory({ config, inventory: authoritative,
    identityCenter: { ...identityCenter, ...(outputs[MGMT_OWNERSHIP_STACK] ? { permissionSetArns: outputs[MGMT_OWNERSHIP_STACK] } : {}) } }) : rediscoverGenerated({
    config,
    previous,
    topologyOutputs: outputs,
    organizationId,
    rootId,
    homeRegion: config.homeRegion,
    instances,
  });
  await deps.persist(generated);
  const accounts = [
    ...(generated.accountIds.dns ? [{ name: 'dns', accountId: generated.accountIds.dns }] : []),
    ...(generated.accountIds.images ? [{ name: 'images', accountId: generated.accountIds.images }] : []),
    ...Object.entries(generated.accountIds.projects ?? {}).flatMap(([project, envs]) => {
      const projectConfig = config.projects.find((p) => p.key === project);
      return Object.entries(envs).map(([env, accountId]) => {
        const envConfig =
          projectConfig?.environments[env as 'beta' | 'prod'] ?? projectConfig?.environments.sandbox?.find((s) => s.name === env);
        const extraRegions = (envConfig?.deployRegions ?? []).filter((r) => r !== config.homeRegion);
        return {
          name: `${project}/${env}`,
          accountId,
          projectKey: project,
          ...(extraRegions.length > 0 ? { regions: extraRegions } : {}),
        };
      });
    }),
  ];
  await deps.init({ accounts, defaultRegion: config.homeRegion });
  await runMemberPhase(deps, {
    config,
    generated,
    memberPhase: input.memberPhase,
    adoptedPolicyId: input.adoptedPolicyId,
    ownedSetArns: outputs[MGMT_OWNERSHIP_STACK],
  });
  return generated;
}

/**
 * Steady-state member phase (locked order): access, opt-in central DNS,
 * repos, images, then pipelines, then management assignments,
 * adopted-policy check, and readiness verification. Skipped when unwired
 * so bootstrap-handoff paths keep working.
 */
async function runMemberPhase(
  deps: Phase2Deps,
  input: { config: OrganizationConfig; generated: GeneratedConfig; memberPhase?: boolean; adoptedPolicyId?: string; ownedSetArns?: Record<string, string> },
): Promise<void> {
  const { config, generated } = input;
  if (input.memberPhase === false) return;
  if (!deps.memberDeploy || !deps.memberOutputs || !deps.verifyOrg) {
    console.warn('warning: member phase not wired — skipping member deploys and verification');
    return;
  }
  const wave1 = buildWave1Targets({ config, generated });
  await deps.memberDeploy(wave1);
  const wave1Outputs = await deps.memberOutputs(
    wave1.map((t) => ({ name: t.stackName, accountId: t.accountId, region: t.region, stackName: t.stackName })),
  );

  const assignments = resolveAccessAssignments({ config, generated }).management.map((a) => ({
    group: a.group,
    permissionSet: a.permissionSet,
    targetAccountId: a.accountId,
  }));
  // Management assignments run in the management account through direct
  // change sets after wave 1 (groups must exist first). The stage carries no
  // set resources of its own: every referenced set must resolve to an ARN —
  // ownership-stage ARNs win; member-owned sets resolve from wave-1 outputs.
  const ownedArns = input.ownedSetArns ?? {};
  const wave1OutputsForAccess = wave1Outputs[ACCESS_STACK] ?? {};
  const usedSets = Array.from(new Set(assignments.map((a) => a.permissionSet)));
  for (const name of usedSets) {
    if (!(name in config.identity.permissionSets)) {
      throw new Error(`management assignment references permission set '${name}' which is not in config.identity.permissionSets`);
    }
  }
  const setArns: Record<string, string> = {};
  for (const name of usedSets) {
    const owned = ownedArns[permissionSetOutputKey(name)];
    const fromWave1 = wave1OutputsForAccess[permissionSetOutputKey(name)];
    const arn = owned ?? fromWave1 ?? '';
    if (arn === '') {
      throw new Error(`management assignment needs permission set '${name}' but no ARN came from the ownership stage or wave-1 access outputs`);
    }
    setArns[name] = arn;
  }

  const groupIds = resolveGroupIds(wave1OutputsForAccess);
  const mgmtApp = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const mgmtStack = new OrgForgeAccessStack(mgmtApp, MGMT_ASSIGNMENTS_STACK, {
    instanceArn: generated.identityCenter.instanceArn,
    identityStoreId: generated.identityCenter.identityStoreId,
    permissionSets: Object.fromEntries(usedSets.map((name) => [name, config.identity.permissionSets[name]])),
    permissionSetArns: setArns,
    groupIds,
    assignments,
    scopeTag: 'management',
    synthesizer: managementSynthesizer(),
  });
  const mgmtAssembly = mgmtApp.synth();
  const mgmtArtifact = mgmtAssembly.getStackArtifact(mgmtStack.artifactId);
  await deps.deploy([{ stackName: MGMT_ASSIGNMENTS_STACK, templateBody: JSON.stringify((mgmtArtifact as { template: unknown }).template) }]);

  // Disabled features disappear from the active projection, not from native
  // ownership. Their managed permissions must still be cleaned before success.
  const imagesAccountId = generated.inventory?.accounts['foundation/images']?.accountId ?? generated.accountIds.images;
  if (imagesAccountId) {
    if (!deps.imagesEc2) {
      throw new Error('images account discovered but imagesEc2 wiring missing: pass an (imagesAccountId) => Promise<ShareAmisDeps> factory');
    }
    const projectIds = generated.accountIds.projects ?? {};
    const shares = (config.foundation.images.enabled ? config.foundation.images.amiShares : []).map((share) => ({
      name: share.name,
      amiIds: [...share.amiIds],
      accountIds: share.projects.flatMap((key) => Object.values(projectIds[key] ?? {})),
    }));
    // The factory binds to the DISCOVERED images account, not the recorded one.
    const installationId = generated.inventory?.installation.installationId ?? `org-forge:${generated.managementAccountId}:${generated.organizationId}`;
    const installationTag = createHash('sha256').update(installationId).digest('hex').slice(0, 16);
    await syncAmiShares(await deps.imagesEc2(imagesAccountId), { installationTag, imagesAccountId, shares });
  }

  if (input.adoptedPolicyId) {
    if (!deps.describePolicy || !deps.attachmentOps) {
      throw new Error('adopted policy wiring incomplete: describePolicy and attachmentOps are required');
    }
    verifyAdoptedContent(await deps.describePolicy(input.adoptedPolicyId));
    await ensureAdoptedAttachment(deps.attachmentOps, { policyId: input.adoptedPolicyId, rootId: generated.rootId });
  }

  const verdict = await deps.verifyOrg(generated);
  if (!verdict.ok) {
    throw new Error(`readiness verification failed: ${verdict.failures.join('; ')}`);
  }
}
