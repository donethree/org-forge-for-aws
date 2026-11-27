import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import { generatedFromInventory, type LiveContext } from '../config/live-context.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import { ROOT_INVENTORY_STACK } from '../inventory/types.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { applyDeploymentManifest, type DeploymentApplyDeps } from '../pipeline/apply-deployment.js';
import { buildDeploymentManifest, type DeploymentTarget } from '../pipeline/deployment-manifest.js';
import { synthesizeMemberTemplates } from '../pipeline/member-composition.js';

/** The bootstrap control plane uses the same journal as subsequent CODE_ZIP runs. */
export async function applyBootstrapTargets(deps: DeploymentApplyDeps & {
  seedSource(repository: { accountId: string; region: string; repositoryName: 'organization'; branch: 'main' }): Promise<void>;
},
  input: { config: OrganizationConfig; identityCenter: GeneratedConfig['identityCenter']; importControl?: 'automatic-v1' }): Promise<LiveContext> {
  const context = async (): Promise<LiveContext> => {
    const inventory = await deps.loadInventory();
    return { version: 1, inventory, active: selectActiveAccounts(input.config, inventory),
      generated: generatedFromInventory({ ...input, inventory }) };
  };
  const initial = await context();
  const manifest = buildDeploymentManifest({ config: input.config, context: initial, previous: initial.inventory.manifest.targets ?? [] });
  const homeAccounts = new Set([initial.generated.accountIds.orgInfra, initial.generated.accountIds.source]);
  const apply = async (select: (target: DeploymentTarget) => boolean) => {
    const live = await context();
    const scoped = { ...manifest, targets: manifest.targets.filter(select) };
    await applyDeploymentManifest(deps, { manifest: scoped,
      allowSelfMutationBootstrap: true,
       freshTemplates: synthesizeMemberTemplates({ config: input.config, context: live, manifest: scoped, importControl: input.importControl }),
      expectedRootFingerprint: templateFingerprint(live.inventory.stacks[ROOT_INVENTORY_STACK].template) });
  };
  await apply((t) => t.kind === 'bootstrap' && homeAccounts.has(t.accountId) && t.region === input.config.homeRegion || t.stackName === ROOT_INVENTORY_STACK);
  await apply((t) => t.kind === 'member' && t.stackName === 'OrganizationSourceStack');
  await deps.seedSource({ accountId: initial.generated.accountIds.orgInfra, region: input.config.homeRegion, repositoryName: 'organization', branch: 'main' });
  await apply((t) => t.kind === 'member' && t.stackName === 'OrganizationPipelineStack');
  return context();
}
