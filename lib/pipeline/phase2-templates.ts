import { App, type Stack } from 'aws-cdk-lib';
import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import type { InventorySnapshot, OwnedStackSnapshot, CfnTemplate } from '../inventory/types.js';
import { reconcileTopology } from '../inventory/reconcile.js';
import { OrgForgeFoundationStack } from '../management/org-forge-foundation-stack.js';
import { OrgForgeProjectStack, projectStackName } from '../management/org-forge-project-stack.js';
import { managementSynthesizer } from '../management/management-synthesizer.js';
import { OrgForgeAccessResourcesStack, type PermissionSetDefinition } from '../access/access-stack.js';
import { MGMT_OWNERSHIP_STACK } from '../access/permission-set-outputs.js';
import { managementOwnedSets, preserveDisabledDiagnostics } from '../access/diagnostics-ownership.js';
import { diagnosticsRequested } from '../access/diagnostics-model.js';

export interface Phase2TopologyStack { stackName: string; templateBody: string }

/** Rendering boundary; orchestration can be verified without invoking CDK synthesis. */
export function defaultSynthStacks(app: App, config: OrganizationConfig, ouIds: { infrastructure: string; applications: string }, inventory?: InventorySnapshot): Phase2TopologyStack[] {
  const stacks: Stack[] = [new OrgForgeFoundationStack(app, 'OrgForgeFoundationStack', { config, infrastructureOuId: ouIds.infrastructure }),
    ...config.projects.map((project) => new OrgForgeProjectStack(app, projectStackName(project.key), { project, applicationsOuId: ouIds.applications }))];
  const assembly = app.synth();
  const synthesized = stacks.map((stack) => ({ stackName: stack.stackName, templateBody: JSON.stringify(assembly.getStackArtifact(stack.artifactId).template) }));
  if (!inventory) return synthesized;
  const freshTemplates = Object.fromEntries(synthesized.map((s) => { const template = JSON.parse(s.templateBody); template.Resources ??= {}; return [s.stackName, template]; }));
  return Object.entries(reconcileTopology({ config, inventory, freshTemplates }).templates).map(([stackName, template]) => ({ stackName, templateBody: JSON.stringify(template) }));
}

export function ownershipTemplate(config: OrganizationConfig, identityCenter: GeneratedConfig['identityCenter'], diagnostics?: PermissionSetDefinition,
  previous?: OwnedStackSnapshot): Phase2TopologyStack | undefined {
  if (!config.identity.enabled) return undefined;
  if (!identityCenter.instanceArn || !identityCenter.identityStoreId) throw new Error('live Identity Center instance/store is required before topology mutation');
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeAccessResourcesStack(app, MGMT_OWNERSHIP_STACK, { ...identityCenter,
    permissionSets: managementOwnedSets(config, diagnostics), synthesizer: managementSynthesizer() });
  let template = app.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
  if (!diagnosticsRequested(config)) template = preserveDisabledDiagnostics(template, previous);
  return { stackName: stack.stackName, templateBody: JSON.stringify(template) };
}
