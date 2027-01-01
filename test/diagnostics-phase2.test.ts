import { expect, test, vi } from 'vitest';
import type { LiveContext } from '../lib/config/live-context.js';
import type { OrganizationConfig } from '../lib/config/schema.js';
import type { CfnTemplate, OwnedStackSnapshot } from '../lib/inventory/types.js';
import type { PermissionSetDefinition } from '../lib/access/access-stack.js';
import { managementOwnedSets, preserveDisabledDiagnostics } from '../lib/access/diagnostics-ownership.js';
import { groupOutputKey, permissionSetOutputKey } from '../lib/access/permission-set-outputs.js';
import { diagnosticsRetained } from '../lib/access/diagnostics-model.js';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import { diagnosticsPhase2Fixture } from './fixtures/diagnostics-phase2.js';
import { nativeContext } from './fixtures/native-context.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { resolveProjectPipeline } from '../lib/access/project-pipeline-logs.js';

// Rendering is the only substituted boundary: NO CDK synthesis. Native readers,
// reconciliation, checkpoints, output validation, policy and deployment waves are real.
vi.mock('../lib/pipeline/phase2-templates.js', () => ({
  defaultSynthStacks: () => {
    const s = nativeContext(true).context.inventory.stacks.OrgForgeProjectPaymentsStack;
    return [{ stackName: s.stackName, templateBody: JSON.stringify(s.template) }];
  },
  ownershipTemplate: (config: OrganizationConfig, identity: { instanceArn: string }, diagnostics?: PermissionSetDefinition, owner?: OwnedStackSnapshot) => {
    if (!config.identity.enabled) return undefined;
    const sets = managementOwnedSets(config, diagnostics);
    let template: CfnTemplate = { Resources: Object.fromEntries(Object.entries(sets).map(([name, set]) => [name, {
      Type: 'AWS::SSO::PermissionSet', Properties: { Name: name, InstanceArn: identity.instanceArn, SessionDuration: `PT${set.sessionHours}H`, ...(set.inlinePolicy ? { InlinePolicy: set.inlinePolicy } : {}) },
    }])), Outputs: Object.fromEntries(Object.keys(sets).map((name) => [permissionSetOutputKey(name), { Value: { 'Fn::GetAtt': [name, 'PermissionSetArn'] } }])) };
    if (!config.identity.permissions.diagnostics.enabled) template = preserveDisabledDiagnostics(template, owner);
    return { stackName: 'OrgForgeAccessOwnershipStack', templateBody: JSON.stringify(template) };
  },
}));
vi.mock('../lib/pipeline/member-composition.js', () => ({
  synthesizeMemberTemplates: ({ config, context, manifest }: any) => {
    const groups = [...config.identity.groups, ...(diagnosticsRetained(config, context.generated) ? ['OrgForgeDiagnostics'] : [])];
    return Object.fromEntries(manifest.targets.filter((t: any) => ['member', 'bootstrap'].includes(t.kind) && t.action === 'deploy').map((t: any) => [t.key,
      t.stackName === 'OrgForgeAccessStack' ? { Resources: Object.fromEntries(groups.map((name: string) => [name, { Type: 'AWS::IdentityStore::Group', Properties: { DisplayName: name, IdentityStoreId: context.generated.identityCenter.identityStoreId } }])),
        Outputs: Object.fromEntries(groups.map((name: string) => [groupOutputKey(name), { Value: { Ref: name } }])) }
        : t.purpose === 'assignments' ? { Resources: Object.fromEntries(resolveAccessAssignments({ config, generated: context.generated }).member.map((a, i) => [`A${i}`, { Type: 'AWS::SSO::Assignment', Properties: a }])) }
          : { Resources: { Fixture: { Type: 'AWS::IAM::Role' } } }]));
  },
  synthesizeManagementAssignments: ({ config, context, groupOutputs }: any) => {
    const assignments = resolveAccessAssignments({ config, generated: context.generated }).management;
    for (const a of assignments) if (!groupOutputs[groupOutputKey(a.group)]) throw new Error('missing group');
    return { Resources: Object.fromEntries(assignments.map((a, i) => [`A${i}`, { Type: 'AWS::SSO::Assignment', Properties: a }])) };
  },
}));

const ownerKey = 'management/111111111111/us-west-2/OrgForgeAccessOwnershipStack';
const memberKey = 'member/222222222222/us-west-2/OrgForgeAccessMemberAssignmentsStack';
const managementKey = 'management/111111111111/us-west-2/OrgForgeAccessAssignmentsStack';
const groupKey = 'member/222222222222/us-west-2/OrgForgeAccessStack';
const diagnosticResources = (template: CfnTemplate) => Object.values(template.Resources).filter((r) => r.Properties?.group === 'OrgForgeDiagnostics');
const run = (f: ReturnType<typeof diagnosticsPhase2Fixture>) => runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });

test('phase2 exposes final context only after structural readiness, not at either synth checkpoint', async () => {
  const f = diagnosticsPhase2Fixture();
  const checkpoints: LiveContext[] = [];
  let verified: LiveContext | undefined;
  f.deps.persist = async (context) => { checkpoints.push(structuredClone(context)); };
  const verify = f.deps.verifyOrg;
  f.deps.verifyOrg = async (manifest, context) => { verified = structuredClone(context); return verify(manifest, context); };
  f.deps.publishVerifiedContext = async (context) => {
    expect(context).toEqual(verified);
    expect(checkpoints).toHaveLength(2);
    expect(context.inventory.manifest.targets?.some((target) => target.stackName === 'OrgForgeAccessAssignmentsStack')).toBe(true);
    f.writes.push('publish');
  };
  await run(f);
  expect(f.writes.slice(-2)).toEqual(['verify', 'publish']);
});

test('readiness failure never publishes final context even after both synth checkpoints', async () => {
  const f = diagnosticsPhase2Fixture();
  f.deps.persist = async () => { f.writes.push('persist-synth'); };
  f.deps.verifyOrg = async () => ({ ok: false, layer: 'deployed-structure', unverified: ['human acceptance'],
    checks: [{ targetKey: 'fixture', status: 'failed', detail: 'service read incomplete' }] });
  const publish = vi.fn();
  f.deps.publishVerifiedContext = publish;
  await expect(run(f)).rejects.toThrow(/service read incomplete/);
  expect(f.writes.filter((item) => item === 'persist-synth')).toHaveLength(2);
  expect(publish).not.toHaveBeenCalled();
});

test('enable resolves owner output before dependent waves and second reconciliation is idempotent', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  const generated = await run(f);
  expect(generated.identityCenter.permissionSetArns?.OrgForgeDiagnostics).toMatch(/^arn:aws:sso:::/);
  expect(f.writes.indexOf('deploy:OrgForgeAccessOwnershipStack')).toBeLessThan(f.writes.indexOf('deploy:OrgForgeAccessStack'));
  expect(f.writes.indexOf('deploy:OrgForgeAccessMemberAssignmentsStack')).toBeLessThan(f.writes.indexOf('deploy:OrgForgeAccessAssignmentsStack'));
  expect(diagnosticResources(f.native.get(memberKey)!.template)).toHaveLength(0);
  expect(diagnosticResources(f.native.get(managementKey)!.template)).toHaveLength(3);
  f.writes.length = 0; await run(f);
  expect(f.writes.filter((w) => w.startsWith('deploy:'))).toEqual([]);
});

test('disable freezes identities/policy without log discovery and re-enable refreshes policy before assignments', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true; await run(f);
  const owner = structuredClone(f.native.get(ownerKey)!); const groups = structuredClone(f.native.get(groupKey)!);
  f.config.identity.permissions.diagnostics.enabled = false;
  const pipeline = f.native.get('member/222222222222/us-west-2/OrganizationPipelineStack')!;
  pipeline.template.Resources.Synth.Properties = { LogsConfig: { CloudWatchLogs: { Status: 'DISABLED' } } };
  await run(f);
  expect(diagnosticResources(f.native.get(memberKey)!.template)).toHaveLength(0);
  expect(diagnosticResources(f.native.get(managementKey)!.template)).toHaveLength(0);
  expect(f.native.get(ownerKey)!.template).toEqual(owner.template);
  expect(f.native.get(ownerKey)!.outputs).toEqual(owner.outputs);
  expect(f.native.get(groupKey)!.template).toEqual(groups.template);
  delete pipeline.template.Resources.Synth.Properties;
  f.config.identity.permissions.diagnostics.enabled = true; await run(f);
  expect(f.native.get(ownerKey)!.physicalIds).toEqual(owner.physicalIds);
  expect(diagnosticResources(f.native.get(managementKey)!.template)).toHaveLength(3);
  f.config.identity.permissions.diagnostics.enabled = false; f.config.identity.enabled = false; await run(f);
  expect(f.native.has(memberKey)).toBe(false); expect(f.native.has(managementKey)).toBe(false);
  expect(f.native.get(ownerKey)!.template).toEqual(owner.template); expect(f.native.get(groupKey)!.template).toEqual(groups.template);
});

test('unproven log scope stops before any topology/assignment mutation', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  delete f.native.get('member/222222222222/us-west-2/OrganizationPipelineStack')!.physicalIds.Synth;
  await expect(run(f)).rejects.toThrow(/pipeline|physical/i);
  expect(f.writes).toEqual([]);
});

test('registered project log discovery failure stops before any topology or assignment writes', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  const registration = { name: 'PaymentsDelivery', stackName: 'PaymentsPipeline', account: { environment: 'beta' } };
  f.config.projects[0].pipelineDiagnostics = { pipelines: [registration] };
  await expect(run(f)).rejects.toThrow(/discovery.*wired/i);
  f.deps.projectPipelineLogs = async (config, context) => {
    const location = resolveProjectPipeline(config, context.inventory, 'payments', 'PaymentsDelivery');
    expect(location).toMatchObject({ accountId: '666666666666', region: 'us-west-2', profile: 'payments-beta-debug' });
    throw new Error('project logs unproven');
  };
  await expect(run(f)).rejects.toThrow('project logs unproven');
  expect(f.writes).toEqual([]);
  Reflect.deleteProperty(registration, 'account');
  f.deps.projectPipelineLogs = async () => { throw new Error('discovery must not be reached'); };
  await expect(run(f)).rejects.toThrow(/account/);
  expect(f.writes).toEqual([]);
});

test.each(['OrgForgeAccessStack', 'OrgForgeAccessMemberAssignmentsStack', 'OrgForgeAccessAssignmentsStack', 'readiness'])('retry after interruption at %s does not duplicate identities', async (at) => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  const deploy = f.deps.deployment.deployTarget; const verify = f.deps.verifyOrg; let interrupted = false;
  f.deps.deployment.deployTarget = async (t, template, expected) => {
    if (!interrupted && t.stackName === at) { interrupted = true; throw new Error('interrupted'); }
    await deploy(t, template, expected);
  };
  f.deps.verifyOrg = async (...args) => { if (at === 'readiness' && !interrupted) { interrupted = true; throw new Error('interrupted'); } return verify(...args); };
  await expect(run(f)).rejects.toThrow('interrupted');
  const ids = structuredClone(f.native.get(ownerKey)!.physicalIds);
  await run(f);
  expect(f.native.get(ownerKey)!.physicalIds).toEqual(ids);
  expect(Object.values(f.native.get(ownerKey)!.template.Resources).filter((r) => r.Properties?.Name === 'OrgForgeDiagnostics')).toHaveLength(1);
});

test('a post-create lost diagnostics output blocks every assignment wave', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  const deploy = f.deps.deployInventoryStack;
  f.deps.deployInventoryStack = async (input) => { await deploy(input); if (input.stackName === 'OrgForgeAccessOwnershipStack')
    delete f.native.get(ownerKey)!.outputs[permissionSetOutputKey('OrgForgeDiagnostics')]; };
  await expect(run(f)).rejects.toThrow(/permission.set|output/i);
  expect(f.native.has(groupKey)).toBe(false);
});

test('new code on an old config adds no diagnostics; enabling later upgrades the same ownership stack', async () => {
  const f = diagnosticsPhase2Fixture();
  await run(f);
  const oldOwner = structuredClone(f.native.get(ownerKey)!);
  const legacyGroupIds = structuredClone(f.native.get(groupKey)!.physicalIds);
  expect(oldOwner.template.Resources).not.toHaveProperty('OrgForgeDiagnostics');
  f.writes.length = 0; await run(f);
  expect(f.writes.filter((w) => w.startsWith('deploy:'))).toEqual([]);
  f.config.identity.permissions.diagnostics.enabled = true; await run(f);
  expect(f.native.get(ownerKey)!.stackId).toBe(oldOwner.stackId);
  expect(f.native.get(ownerKey)!.physicalIds.OrganizationAdmin).toBe(oldOwner.physicalIds.OrganizationAdmin);
  for (const [key, id] of Object.entries(legacyGroupIds)) expect(f.native.get(groupKey)!.physicalIds[key]).toBe(id);
});

test('interrupted owner creation retries its recorded intent before assigning diagnostics', async () => {
  const f = diagnosticsPhase2Fixture(); f.config.identity.permissions.diagnostics.enabled = true;
  const deploy = f.deps.deployInventoryStack; let interrupted = false;
  f.deps.deployInventoryStack = async (input) => {
    if (!interrupted && input.stackName === 'OrgForgeAccessOwnershipStack') { interrupted = true; throw new Error('interrupted'); }
    await deploy(input);
  };
  await expect(run(f)).rejects.toThrow('interrupted');
  expect(f.native.has(groupKey)).toBe(false);
  await run(f);
  expect(diagnosticResources(f.native.get(managementKey)!.template)).toHaveLength(3);
});

test.each([false, true])('later project activation works after management provisioning, diagnostics=%s', async (diagnostics) => {
  const f = diagnosticsPhase2Fixture();
  f.config.identity.permissions.diagnostics.enabled = diagnostics;
  f.config.projects[0].environments.beta!.enabled = false;
  const lockedSets = new Set<string>();
  const rejectDelegation = (kind: string, template: CfnTemplate) => {
    const assignments = Object.values(template.Resources).filter((r) => r.Type === 'AWS::SSO::Assignment').map((r) => {
      const p = r.Properties;
      if (typeof p?.permissionSet !== 'string' || typeof p.accountId !== 'string') throw new Error('invalid fixture assignment');
      return { permissionSet: p.permissionSet, accountId: p.accountId };
    });
    if (kind === 'member' && assignments.some((a) => lockedSets.has(a.permissionSet))) throw new Error('sso:CreateAccountAssignment denied for management-provisioned permission set');
    return assignments;
  };
  const deploy = f.deps.deployment.deployTarget;
  f.deps.deployment.deployTarget = async (t, template, expected) => {
    const assignments = rejectDelegation(t.kind, template);
    await deploy(t, template, expected);
    if (t.kind === 'management') for (const a of assignments) if (a.accountId === '111111111111') lockedSets.add(a.permissionSet);
  };
  const remove = f.deps.deployment.deleteTarget;
  f.deps.deployment.deleteTarget = async (t) => {
    const native = f.native.get(t.key);
    if (native) rejectDelegation(t.kind, native.template);
    await remove(t);
  };
  await run(f);
  expect([...lockedSets].sort()).toEqual(diagnostics ? ['OrgForgeDiagnostics', 'OrganizationAdmin'] : ['OrganizationAdmin']);
  f.config.projects[0].environments.beta!.enabled = true;
  await run(f);
  const projectAssignments = Object.values(f.native.get(managementKey)!.template.Resources)
    .filter((r) => r.Properties?.accountId === '666666666666').map((r) => r.Properties!.permissionSet).sort();
  expect(projectAssignments).toEqual(diagnostics ? ['OrgForgeDiagnostics', 'OrganizationAdmin'] : ['OrganizationAdmin']);
  expect(rejectDelegation('member', f.native.get(memberKey)!.template).some((a) => lockedSets.has(a.permissionSet))).toBe(false);
  f.writes.length = 0; await run(f);
  expect(f.writes.filter((w) => w.startsWith('deploy:'))).toEqual([]);
  f.config.identity.permissions.diagnostics.enabled = false; f.config.identity.enabled = false;
  await run(f);
  expect(f.native.has(memberKey)).toBe(false); expect(f.native.has(managementKey)).toBe(false);
});

test.each(['instance', 'store'])('discovery cannot move installed identity %s coordinates before any writes', async (field) => {
  const f = diagnosticsPhase2Fixture(); await run(f); // pre-feature installation
  f.config.identity.permissions.diagnostics.enabled = true;
  const discover = f.deps.discover;
  f.deps.discover = async () => {
    const d = await discover();
    if (field === 'instance') d.instances[0].instanceArn = 'arn:aws:sso:::instance/ssoins-0000000000000000';
    else d.instances[0].identityStoreId = 'd-0000000000';
    return d;
  };
  const before = structuredClone([...f.native]); f.writes.length = 0;
  await expect(run(f)).rejects.toThrow(/instance|store|identity/i);
  expect(f.writes).toEqual([]); expect([...f.native]).toEqual(before);
});
