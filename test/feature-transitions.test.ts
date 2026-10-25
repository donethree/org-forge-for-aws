import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { applyDeploymentManifest } from '../lib/pipeline/phase2.js';
import type { DeploymentManifest, DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { manifestTemplate, templateFingerprint } from '../lib/inventory/manifest.js';
import { parseInventoryManifest, type CfnTemplate, type InventoryManifest, type InventorySnapshot, type OwnedStackSnapshot } from '../lib/inventory/types.js';
import { inventorySnapshots } from './fixtures/inventory.js';

const installationId = 'org-forge:111111111111:o-example';
function target(kind: DeploymentTarget['kind'], accountId: string, stackName: string, purpose: DeploymentTarget['purpose']): DeploymentTarget {
  return { key: `${kind}/${accountId}/us-west-2/${stackName}`, kind, accountId, region: 'us-west-2', stackName, purpose, action: 'deploy' };
}
const targets = [
  target('management', '111111111111', 'OrgForgeAccessOwnershipStack', 'identity-resources'),
  target('member', '222222222222', 'OrgForgeAccessStack', 'identity-resources'),
  target('member', '222222222222', 'OrgForgeAccessMemberAssignmentsStack', 'assignments'),
  target('management', '111111111111', 'OrgForgeAccessAssignmentsStack', 'assignments'),
  target('member', '333333333333', 'AppReposStack', 'source'),
  { ...target('member', '222222222222', 'OrgForgeProjectPipelinePayments', 'pipeline'), projectKey: 'payments' },
];
function manifest(enabled: boolean): DeploymentManifest {
  return { installationId, identityWork: enabled ? 'manage' : 'cleanup', targets: targets.map((t) => ({ ...t,
    action: enabled ? 'deploy' : t.purpose === 'assignments' ? 'delete' : t.purpose === 'identity-resources' ? 'preserve' : 'deactivate' })) };
}
function templates(): Record<string, CfnTemplate> {
  return Object.fromEntries(targets.map((t) => [t.key, { Resources:
    t.purpose === 'identity-resources' ? { Reusable: { Type: t.kind === 'management' ? 'AWS::SSO::PermissionSet' : 'AWS::IdentityStore::Group', Properties: { Name: 'owned-identity' } } }
      : t.purpose === 'assignments' ? { Assignment: { Type: 'AWS::SSO::Assignment', Properties: { TargetId: '666666666666' } } }
      : t.purpose === 'source' ? { Repo: { Type: 'AWS::CodeCommit::Repository', DeletionPolicy: 'Retain', Properties: { RepositoryName: 'payments' } },
        ReadRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'AppGitReadRolePayments', AssumeRolePolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: 'arn:aws:iam::222222222222:root' } }] } } },
        Rule: { Type: 'AWS::Events::Rule', Properties: { State: 'ENABLED' } } }
        : { Pipeline: { Type: 'AWS::CodePipeline::Pipeline', DeletionPolicy: 'Retain', Properties: { Name: 'Payments', Stages: [{ Name: 'Source' }, { Name: 'Beta' }, { Name: 'Approval' }, { Name: 'Prod' }] } },
          Artifacts: { Type: 'AWS::S3::Bucket', DeletionPolicy: 'Retain', Properties: { BucketName: 'retained-payments-artifacts' } },
          Rule: { Type: 'AWS::Events::Rule', Properties: { State: 'ENABLED' } } },
  } as CfnTemplate]));
}

/** Files model native CFN state only; each caller workspace is disposable and has no Git/generated state. */
function cloudFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-native-transition-'));
  const { manifest: original, snapshots } = inventorySnapshots();
  const root = snapshots.OrgForgeBootstrapStack;
  root.template.Resources.ApplicationsOU = { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Applications' } };
  root.template.Outputs = { ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } } };
  const rootPath = join(dir, 'root.json');
  writeFileSync(rootPath, JSON.stringify(root));
  const nativePath = (key: string) => join(dir, `${encodeURIComponent(key)}.json`);
  const events: string[] = [];
  let crash = false;
  let running: string[] = [];
  const readRoot = (): OwnedStackSnapshot => JSON.parse(readFileSync(rootPath, 'utf8'));
  const readTarget = async (t: DeploymentTarget): Promise<OwnedStackSnapshot | null> => {
    try { return JSON.parse(readFileSync(nativePath(t.key), 'utf8')); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error;
    }
  };
  const deps = {
    async loadInventory(): Promise<InventorySnapshot> {
      const current = readRoot(); const manifest = parseInventoryManifest(current.template.Metadata!.OrgForgeInventory);
      const stacks: Record<string, OwnedStackSnapshot> = { ...snapshots, OrgForgeBootstrapStack: current };
      for (const t of targets.filter((t) => t.kind === 'management')) { const s = await readTarget(t); if (s) stacks[t.stackName] = s; }
      return { manifest, accounts: manifest.accounts, stacks, accountStates: Object.fromEntries(Object.values(manifest.accounts).map((a) => [a.accountId!, 'ACTIVE'])) };
    },
    async persistInventory(next: InventoryManifest) {
      const current = readRoot();
      current.template = manifestTemplate(current.template, next);
      writeFileSync(rootPath, JSON.stringify(current)); events.push('checkpoint');
    },
    readTarget,
    async deployTarget(t: DeploymentTarget, template: CfnTemplate) {
      if (!Object.keys(template.Resources).length) throw new Error('empty native deployment forbidden');
      const before = await readTarget(t);
      events.push(`${before ? 'update' : 'create'}:${t.stackName}`);
      const snapshot: OwnedStackSnapshot = { stackName: t.stackName, stackId: `arn:aws:cloudformation:${t.region}:${t.accountId}:stack/${t.stackName}/native`,
        status: 'UPDATE_COMPLETE', template, outputs: {}, physicalIds: before?.physicalIds ?? { Reusable: `${t.stackName}-physical-original` },
        tags: { 'org-forge:installation': installationId } };
      writeFileSync(nativePath(t.key), JSON.stringify(snapshot));
      if (crash) { crash = false; throw new Error('crash after native success'); }
    },
    async deleteTarget(t: DeploymentTarget) { events.push(`delete:${t.stackName}`); rmSync(nativePath(t.key), { force: true }); },
    async waitDeleted(t: DeploymentTarget) { events.push(`wait:${t.stackName}`); },
    async runningExecutions() { return running; },
    async reconcileImages() { events.push('images-cleanup'); },
  };
  async function fromFreshWorkspace(deployment: DeploymentManifest, freshTemplates: Record<string, CfnTemplate>) {
    const workspace = mkdtempSync(join(tmpdir(), 'org-forge-codezip-transition-'));
    try {
      writeFileSync(join(workspace, 'desired.json'), JSON.stringify({ manifest: deployment, freshTemplates }));
      const input = JSON.parse(readFileSync(join(workspace, 'desired.json'), 'utf8'));
      return await applyDeploymentManifest(deps, { ...input, expectedRootFingerprint: templateFingerprint(readRoot().template) });
    } finally { rmSync(workspace, { recursive: true }); }
  }
  return { dir, original, deps, events, readTarget, readRoot, fromFreshWorkspace,
    crashNext() { crash = true; }, setRunning(ids: string[]) { running = ids; } };
}

test('install, disable/remove and reenable across fresh CODE_ZIP workspaces retain native resource identities and clean assignments', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates());
    const groupId = (await c.readTarget(targets[1]))!.physicalIds.Reusable;
    const pipelineBefore = (await c.readTarget(targets[5]))!.template;
    c.events.length = 0;
    await c.fromFreshWorkspace(manifest(false), {});
    expect(c.events[0]).toBe('images-cleanup');
    expect(await c.readTarget(targets[2])).toBeNull(); expect(await c.readTarget(targets[3])).toBeNull();
    expect(c.events).toContain('wait:OrgForgeAccessMemberAssignmentsStack');
    expect(c.events).toContain('wait:OrgForgeAccessAssignmentsStack');
    expect((await c.readTarget(targets[1]))!.physicalIds.Reusable).toBe(groupId);
    expect((await c.readTarget(targets[5]))!.template.Resources.Artifacts).toEqual(pipelineBefore.Resources.Artifacts);
    expect(JSON.stringify((await c.readTarget(targets[4]))!.template.Resources.ReadRole)).toContain('Deny');
    const afterOff = parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory);
    expect(afterOff.accounts).toEqual(c.original.accounts);
    expect(afterOff.stacks.OrgForgeAccessAssignmentsStack).toBeUndefined();
    await c.fromFreshWorkspace(manifest(true), templates());
    expect((await c.readTarget(targets[1]))!.physicalIds.Reusable).toBe(groupId);
    expect((await c.readTarget(targets[5]))!.template.Resources.Pipeline.Properties!.DisableInboundStageTransitions).toBeUndefined();
    expect((await c.readTarget(targets[4]))!.template.Resources.ReadRole).toEqual(templates()[targets[4].key].Resources.ReadRole);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('fresh retry recovers a stack created before process failure without repeating native creation', async () => {
  const c = cloudFixture();
  try {
    c.crashNext();
    await expect(c.fromFreshWorkspace(manifest(true), templates())).rejects.toThrow(/crash/);
    await c.fromFreshWorkspace(manifest(true), templates());
    expect(c.events.filter((e) => e === `create:${targets[0].stackName}`)).toHaveLength(1);
    expect(parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory).targets).toHaveLength(targets.length);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('a running app execution blocks deactivation before image cleanup or any native mutation', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates());
    c.events.length = 0; c.setRunning(['active-execution']);
    await expect(c.fromFreshWorkspace(manifest(false), {})).rejects.toThrow(/running|execution|wait/i);
    expect(c.events).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('an owned target missing outside a recorded deletion fails before any mutation', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates());
    rmSync(join(c.dir, `${encodeURIComponent(targets[5].key)}.json`)); c.events.length = 0;
    await expect(c.fromFreshWorkspace(manifest(false), {})).rejects.toThrow(/missing owned/);
    expect(c.events).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('interrupted deletion resumes its waiter instead of issuing DeleteStack again', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates());
    const t = { ...targets[2], action: 'delete' as const };
    const root = c.readRoot(); const next = parseInventoryManifest(root.template.Metadata!.OrgForgeInventory);
    next.targets = next.targets!.map((target) => target.key === t.key ? t : target);
    next.targetStates![t.key] = { state: 'deleting' };
    root.template = manifestTemplate(root.template, next);
    writeFileSync(join(c.dir, 'root.json'), JSON.stringify(root));
    const native = (await c.readTarget(t))!; native.status = 'DELETE_IN_PROGRESS';
    const path = join(c.dir, `${encodeURIComponent(t.key)}.json`); writeFileSync(path, JSON.stringify(native));
    await applyDeploymentManifest({ ...c.deps,
      async deleteTarget() { throw new Error('DeleteStack must not repeat while deleting'); },
      async waitDeleted() { rmSync(path); },
    }, { manifest: { installationId, identityWork: 'cleanup', targets: [t] }, freshTemplates: {}, expectedRootFingerprint: templateFingerprint(root.template) });
    expect(await c.readTarget(t)).toBeNull();
    expect(parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory).targetStates![t.key]).toBeUndefined();
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('toolkit bootstrap is journaled once and an existing owned toolkit never needs an empty synthesized template', async () => {
  const c = cloudFixture();
  try {
    const t = target('bootstrap', '222222222222', 'CDKToolkit', 'baseline');
    const deployment: DeploymentManifest = { installationId, identityWork: 'none', targets: [t] };
    const deps = { ...c.deps, async bootstrapTarget(target: DeploymentTarget) {
      await c.deps.deployTarget(target, { Resources: { Version: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: '1', Name: '/cdk-bootstrap/fixture/version' } } } });
    } };
    await applyDeploymentManifest(deps, { manifest: deployment, freshTemplates: {}, expectedRootFingerprint: templateFingerprint(c.readRoot().template) });
    await applyDeploymentManifest(deps, { manifest: deployment, freshTemplates: {}, expectedRootFingerprint: templateFingerprint(c.readRoot().template) });
    expect(c.events.filter((event) => event === 'create:CDKToolkit')).toHaveLength(1);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('reenabling during an interrupted deletion finishes the recorded deletion before recreating assignments', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates());
    const desired = targets[2]; const deleting = { ...desired, action: 'delete' as const };
    const root = c.readRoot(); const next = parseInventoryManifest(root.template.Metadata!.OrgForgeInventory);
    next.targets = next.targets!.map((t) => t.key === desired.key ? deleting : t);
    next.targetStates![desired.key] = { state: 'deleting' };
    root.template = manifestTemplate(root.template, next); writeFileSync(join(c.dir, 'root.json'), JSON.stringify(root));
    const native = (await c.readTarget(desired))!; native.status = 'DELETE_IN_PROGRESS';
    const path = join(c.dir, `${encodeURIComponent(desired.key)}.json`); writeFileSync(path, JSON.stringify(native));
    let waited = false;
    await applyDeploymentManifest({ ...c.deps,
      async waitDeleted() { waited = true; rmSync(path); },
      async deployTarget(t, template) { expect(waited).toBe(true); await c.deps.deployTarget(t, template); },
    }, { manifest: { installationId, identityWork: 'manage', targets: [desired] }, freshTemplates: templates(), expectedRootFingerprint: templateFingerprint(root.template) });
    expect(waited).toBe(true);
    expect((await c.readTarget(desired))!.status).toBe('UPDATE_COMPLETE');
    expect(parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory).targetStates![desired.key].state).toBe('owned');
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('already-applied account inventory records native ownership without resubmitting a stale root template', async () => {
  const c = cloudFixture();
  try {
    const root = target('management', '111111111111', 'OrgForgeBootstrapStack', 'inventory');
    const project = target('management', '111111111111', 'OrgForgeProjectPaymentsStack', 'inventory');
    await applyDeploymentManifest({ ...c.deps,
      async readTarget(t) { return t.purpose === 'inventory' ? (await c.deps.loadInventory()).stacks[t.stackName] : c.deps.readTarget(t); },
      async deployTarget() { throw new Error('account topology is applied by its native identity reconciler, never by target projection'); },
    }, { manifest: { installationId, identityWork: 'none', targets: [project, root] }, freshTemplates: {}, expectedRootFingerprint: templateFingerprint(c.readRoot().template) });
    const recorded = parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory);
    expect(recorded.targets).toHaveLength(2);
    expect(recorded.targetStates![root.key]).toEqual({ state: 'owned' });
    expect(recorded.stacks.OrgForgeBootstrapStack).toBeUndefined();
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('foreign-account target coordinates refuse before even managed image reconciliation', async () => {
  const c = cloudFixture();
  try {
    const foreign = target('member', '999999999999', 'AppReposStack', 'source');
    await expect(c.fromFreshWorkspace({ installationId, identityWork: 'none', targets: [foreign] }, {
      [foreign.key]: { Resources: { Repo: { Type: 'AWS::CodeCommit::Repository', Properties: { RepositoryName: 'foreign' } } } },
    })).rejects.toThrow(/native inventory|account|foreign/i);
    expect(c.events).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('a deliberately empty never-created stack is absent from effective readiness targets, not falsely marked applied', async () => {
  const c = cloudFixture();
  try {
    const t = targets[4];
    const result = await c.fromFreshWorkspace({ installationId, identityWork: 'none', targets: [t] }, { [t.key]: { Resources: {} } });
    expect(result.targets).toEqual([]);
    expect(await c.readTarget(t)).toBeNull();
    expect(parseInventoryManifest(c.readRoot().template.Metadata!.OrgForgeInventory).targets ?? []).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('a root fingerprint conflict refuses before image cleanup or native changes', async () => {
  const c = cloudFixture();
  try {
    await expect(applyDeploymentManifest(c.deps, { manifest: manifest(true), freshTemplates: templates(), expectedRootFingerprint: '0'.repeat(64) }))
      .rejects.toThrow(/concurrent|ownership changed/);
    expect(c.events).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});

test('a target changed after batch preflight is never overwritten with its stale planned template', async () => {
  const c = cloudFixture();
  try {
    await c.fromFreshWorkspace(manifest(true), templates()); c.events.length = 0;
    const t = targets[5]; let reads = 0;
    await expect(applyDeploymentManifest({ ...c.deps, async readTarget(target) {
      const native = await c.readTarget(target);
      if (native && target.key === t.key && ++reads === 2) native.template.Resources.Rule.Properties!.State = 'DISABLED';
      return native;
    } }, { manifest: { installationId, identityWork: 'none', targets: [{ ...t, action: 'deactivate' }] }, freshTemplates: {},
      expectedRootFingerprint: templateFingerprint(c.readRoot().template) })).rejects.toThrow(/changed concurrently/);
    expect(c.events.filter((e) => e.startsWith('update:') || e.startsWith('delete:'))).toEqual([]);
  } finally { rmSync(c.dir, { recursive: true }); }
});
