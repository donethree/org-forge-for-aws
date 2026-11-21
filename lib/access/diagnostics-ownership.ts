import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { LiveContext } from '../config/live-context.js';
import type { CfnTemplate, OwnedStackSnapshot } from '../inventory/types.js';
import type { PermissionSetDefinition } from './access-stack.js';
import { diagnosticsRequested, DIAGNOSTICS_PERMISSION_SET, DIAGNOSTICS_SESSION_HOURS } from './diagnostics-model.js';
import { MANAGEMENT_PERMISSION_SET } from './resolve-access.js';
import { MGMT_OWNERSHIP_STACK, permissionSetArnsFromOwner, permissionSetOutputKey } from './permission-set-outputs.js';
import { deriveOrganizationPipelineLogGroups, type DiagnosticsLogScope } from './diagnostics-log-scope.js';
import { buildDiagnosticsPolicy } from './diagnostics-policy.js';

export function managementOwnedSets(config: OrganizationConfig, diagnostics?: PermissionSetDefinition): Record<string, PermissionSetDefinition> {
  if (!config.identity.enabled) return {};
  const set = config.identity.permissionSets[MANAGEMENT_PERMISSION_SET];
  if (!set) throw new Error(`missing management-owned permission set '${MANAGEMENT_PERMISSION_SET}'`);
  if (diagnosticsRequested(config) && !diagnostics) throw new Error('diagnostics policy requires proven pipeline log scope');
  return { [MANAGEMENT_PERMISSION_SET]: set, ...(diagnostics ? { [DIAGNOSTICS_PERMISSION_SET]: diagnostics } : {}) };
}

/** Called before topology mutation. Disabled installs never need fresh log reads. */
export async function prepareDiagnosticsOwnership(input: { config: OrganizationConfig; context: LiveContext;
  identityCenter: GeneratedConfig['identityCenter']; readPipeline(): Promise<OwnedStackSnapshot | null>;
  projectLogs?: DiagnosticsLogScope[] }): Promise<PermissionSetDefinition | undefined> {
  if (!diagnosticsRequested(input.config)) return undefined;
  const { installation } = input.context.inventory.manifest;
  const logs = deriveOrganizationPipelineLogGroups({ stack: await input.readPipeline(), installationId: installation.installationId,
    expectedAccountId: input.context.generated.accountIds.orgInfra, expectedRegion: installation.homeRegion });
  return { sessionHours: DIAGNOSTICS_SESSION_HOURS, policies: [], inlinePolicy: buildDiagnosticsPolicy({
    managementAccountId: installation.managementAccountId, organizationId: installation.organizationId,
    instanceArn: input.identityCenter.instanceArn, identityStoreId: input.identityCenter.identityStoreId, logs, projectLogs: input.projectLogs }) };
}

/** Never replace installed permission sets/groups because discovery changed. */
export async function validateDiagnosticsIdentity(input: { config: OrganizationConfig; context: LiveContext;
  identityCenter: GeneratedConfig['identityCenter']; readGroups(): Promise<OwnedStackSnapshot | null> }): Promise<void> {
  const owner = input.context.inventory.stacks[MGMT_OWNERSHIP_STACK];
  const installed = Object.values(owner?.template.Resources ?? {}).some((r) => r.Properties?.Name === DIAGNOSTICS_PERMISSION_SET);
  if (!input.config.identity.enabled || !diagnosticsRequested(input.config) && !installed) return;
  for (const resource of Object.values(owner?.template.Resources ?? {})) {
    if (resource.Type === 'AWS::SSO::PermissionSet' && resource.Properties?.InstanceArn !== input.identityCenter.instanceArn) {
      throw new Error('discovered Identity Center instance disagrees with native ownership; refusing permission-set replacement');
    }
  }
  const groups = await input.readGroups();
  if (!groups) return; // no delegated stack has been created yet
  const installation = input.context.inventory.manifest.installation;
  if (groups.stackName !== 'OrgForgeAccessStack' || groups.tags['org-forge:installation'] !== installation.installationId ||
      !groups.stackId.startsWith(`arn:aws:cloudformation:${installation.homeRegion}:${input.context.generated.accountIds.orgInfra}:stack/OrgForgeAccessStack/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(groups.status)) throw new Error('delegated identity group ownership is invalid');
  const resources = Object.values(groups.template.Resources).filter((r) => r.Type === 'AWS::IdentityStore::Group');
  if (!resources.length || resources.some((r) => r.Properties?.IdentityStoreId !== input.identityCenter.identityStoreId)) {
    throw new Error('discovered Identity Store disagrees with native group ownership; refusing group replacement');
  }
}

/** Freeze the installed resource (including unknown properties) and output on disable. */
export function preserveDisabledDiagnostics(fresh: CfnTemplate, owner?: OwnedStackSnapshot): CfnTemplate {
  if (!owner) return fresh;
  const names = { required: [MANAGEMENT_PERMISSION_SET], optional: [DIAGNOSTICS_PERMISSION_SET] };
  if (!permissionSetArnsFromOwner(owner, names)[DIAGNOSTICS_PERMISSION_SET]) return fresh;
  const [id, resource] = Object.entries(owner.template.Resources).find(([, r]) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === DIAGNOSTICS_PERMISSION_SET)!;
  if (fresh.Resources[id]) throw new Error('retained diagnostics logical identity conflicts with fresh ownership template');
  const key = permissionSetOutputKey(DIAGNOSTICS_PERMISSION_SET);
  return { ...fresh, Resources: { ...fresh.Resources, [id]: structuredClone(resource) },
    Outputs: { ...fresh.Outputs, [key]: structuredClone(owner.template.Outputs![key]) } };
}

export function requireDiagnosticsArn(config: OrganizationConfig, generated: GeneratedConfig): void {
  if (diagnosticsRequested(config) && !generated.identityCenter.permissionSetArns?.[DIAGNOSTICS_PERMISSION_SET]) {
    throw new Error(`missing management-owned permission-set ARN '${DIAGNOSTICS_PERMISSION_SET}' after ownership deployment (${MGMT_OWNERSHIP_STACK})`);
  }
}
