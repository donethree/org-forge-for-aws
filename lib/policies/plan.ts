import { createHash } from 'node:crypto';
import type { OrganizationConfig } from '../config/schema.js';
import { templateFingerprint } from '../inventory/manifest.js';
import type { CfnTemplate, InstallationIdentity } from '../inventory/types.js';
import { packScpTarget, SCP_ORG_LIMIT, type AppliedScpBundle, type ScpTargetDelta } from './bundles.js';
import { scpSelectionId } from './catalog/contracts.js';
import { canonicalScpJson, compileScpTarget } from './compiler.js';
import type { ScpEvidence, ScpTarget } from './evidence.js';
import { describeScpTopologyImpact, verifyScpRegions } from './impact.js';
import { legacyScpId, projectLegacyScps, readNativeScpState, renderScpStack } from './native-policy-state.js';
import { LEGACY_SCP_STACK, scpBundleStackName } from './scp-names.js';

export interface ScpStackDelta {
  stackName: string;
  target: ScpTarget;
  stackId: string | null;
  priorFingerprint: string | null;
  before: readonly AppliedScpBundle[];
  after: readonly AppliedScpBundle[];
  template: CfnTemplate;
  fingerprint: string;
}
export interface ScpPlan {
  installation: InstallationIdentity;
  rootId: string;
  changes: ScpStackDelta[];
  targets: { target: ScpTarget; counts: ScpTargetDelta['counts']; inherited: { id: string; policies: readonly string[] }[] }[];
  impact: ReturnType<typeof describeScpTopologyImpact>;
  warnings: string[];
}
export const scpFingerprint = (value: unknown) => createHash('sha256').update(canonicalScpJson(value)).digest('hex');

export function buildScpPlan({ config, evidence, baseline }: { config: OrganizationConfig; evidence: ScpEvidence; baseline?: CfnTemplate }): ScpPlan {
  verifyScpRegions(config);
  const { inventory, hierarchy } = evidence;
  const installation = inventory.manifest.installation;
  const state = readNativeScpState(evidence);
  const impact = describeScpTopologyImpact(config, evidence);
  const plan: ScpPlan = { installation, rootId: hierarchy.rootId, changes: [], targets: [], impact, warnings: [] };
  const byKey = new Map(config.projects.map((p) => [`project/${p.key}`, p]));
  for (const project of config.projects) {
    if (project.scps.length && !evidence.targets.has(`project/${project.key}`)) {
      throw new Error(`project/${project.key} has no verified OU; reconcile topology first with scps: []`);
    }
  }
  const sorted = [...evidence.targets.values()].sort((a, b) => Number(b.key === 'root') - Number(a.key === 'root') || a.key.localeCompare(b.key));
  const rootControls = new Set(config.security.scps.map(scpSelectionId));
  let created = 0;
  for (const target of sorted) {
    const root = target.key === 'root';
    const project = byKey.get(target.key);
    const before = state.get(target.key) ?? [];
    if (!root && !project && before.some((b) => b.attached)) throw new Error(`detach ${target.key} SCPs with scps: [] before removing the project in a separate revision`);
    const selections = root ? config.security.scps : project?.scps ?? [];
    const directIds = evidence.direct.get(target.id);
    if (!directIds) throw new Error(`missing SCP direct evidence for ${target.key}`);
    const delta = packScpTarget({ compiled: compileScpTarget(target, selections), before, usage: { directIds, totalPolicies: evidence.policies.size } });
    const inherited = root ? [] : [hierarchy.rootId, target.parentId!].map((id) => ({ id, policies: evidence.direct.get(id) ?? [] }));
    plan.targets.push({ target, counts: delta.counts, inherited });
    if (!root && selections.length && !target.accounts.length) plan.warnings.push(`${target.key}: no current member accounts; does not protect the shared repository`);
    for (const id of root ? [] : selections.map(scpSelectionId).filter((id) => rootControls.has(id)).sort()) {
      plan.warnings.push(`${target.key}: ${id} overlaps an inherited root selection; SCPs do not override each other`);
    }
    if (!delta.ops.length) continue;
    const blocked = impact.pending.filter((i) => i.scopes.includes(target.key));
    if (blocked.length) throw new Error(`apply affected topology separately before SCP changes at ${target.key}: ${blocked.map((i) => i.key).join(', ')}`);
    created += delta.counts.created;
    const stage = (stackName: string, template: CfnTemplate, legacy: boolean) => {
      if (Buffer.byteLength(JSON.stringify(template), 'utf8') > 51_200 || Object.keys(template.Resources).length > 500 ||
          Object.keys(template.Outputs ?? {}).length > 200) throw new Error(`SCP stack ${stackName} exceeds the native template size limit`);
      const old = inventory.stacks[stackName];
      const subset = (items: readonly AppliedScpBundle[]) => items.filter((b) => (typeof b.slot === 'string') === legacy);
      const data = { stackName, target, stackId: old?.stackId ?? null, priorFingerprint: old ? templateFingerprint(old.template) : null,
        before: subset(delta.before), after: subset(delta.after), template };
      plan.changes.push({ ...data, fingerprint: scpFingerprint(data) });
    };
    if (delta.ops.some(({ after }) => typeof after.slot === 'string')) {
      const old = inventory.stacks[LEGACY_SCP_STACK];
      const base = old ? { ...old.template, Resources: Object.fromEntries(Object.entries(old.template.Resources).filter(([, r]) => !legacyScpId(r))) }
        : baseline ?? { Resources: {} };
      stage(LEGACY_SCP_STACK, projectLegacyScps(base, delta, old), true);
    }
    if (delta.ops.some(({ after }) => typeof after.slot === 'number')) stage(scpBundleStackName(target.key), renderScpStack(delta, installation)!, false);
  }
  if (evidence.policies.size + created > SCP_ORG_LIMIT) throw new Error(`combined SCP plan exceeds the ${SCP_ORG_LIMIT} organization policy limit`);
  return plan;
}
