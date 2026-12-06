import { expect, test } from 'vitest';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { manifestTemplate, templateFingerprint } from '../lib/inventory/manifest.js';
import { ROOT_INVENTORY_STACK, type OwnedStackSnapshot } from '../lib/inventory/types.js';
import { applyDeploymentManifest, type DeploymentApplyDeps } from '../lib/pipeline/apply-deployment.js';
import { buildDeploymentManifest, persistDeploymentManifest, type DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { nativeContext } from './fixtures/native-context.js';

function fixture(action: 'deploy' | 'deactivate' = 'deploy') {
  const { config, context } = nativeContext();
  const { inventory } = context;
  const root = inventory.stacks[ROOT_INVENTORY_STACK];
  const { installationId, homeRegion: region } = inventory.manifest.installation;
  const names = deliveryNames(installationId, 'payments');
  const target = (accountId: string, stackName: string, purpose: 'project-foundation' | 'author-bridge'): DeploymentTarget => ({
    kind: 'member', key: `member/${accountId}/${region}/${stackName}`, accountId, region, stackName, purpose,
    action, projectKey: 'payments', updateOwner: 'foundation',
  });
  const source = target('333333333333', names.foundationStackName, 'project-foundation');
  const bridge = target('666666666666', `${names.stackPrefix}AuthorBridge`, 'author-bridge');
  const historical = [source, bridge];
  inventory.manifest.targets = historical;
  inventory.manifest.targetStates = Object.fromEntries(historical.map((t) => [t.key, { state: 'owned' }]));
  root.template = manifestTemplate(root.template, inventory.manifest);
  const native = new Map<string, OwnedStackSnapshot>(historical.map((t) => [t.key, {
    stackName: t.stackName, stackId: `arn:aws:cloudformation:${region}:${t.accountId}:stack/${t.stackName}/original`,
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': installationId }, outputs: {}, physicalIds: {},
    template: { Resources: { Role: { Type: 'AWS::IAM::Role', Properties: { AssumeRolePolicyDocument: { Statement: [
      { Effect: action === 'deploy' ? 'Allow' : 'Deny', Action: 'sts:AssumeRole', Principal: { AWS: '*' } },
    ] } } } } },
  }]));
  const writes: string[] = [];
  const deps: DeploymentApplyDeps = {
    async loadInventory() { return inventory; },
    async persistInventory(next) { writes.push('inventory'); inventory.manifest = next; root.template = manifestTemplate(root.template, next); },
    async readTarget(t) { return structuredClone(native.get(t.key) ?? null); },
    async deployTarget(t, template) { writes.push(t.key); native.get(t.key)!.template = template; },
    async deleteTarget(t) { writes.push(`delete:${t.key}`); },
    async waitDeleted() {},
    async runningExecutions() { return []; },
  };
  const apply = (targets: DeploymentTarget[]) => applyDeploymentManifest(deps, {
    manifest: { installationId, identityWork: 'none', targets },
    freshTemplates: Object.fromEntries(historical.map((t) => [t.key, { ...native.get(t.key)?.template,
      Resources: { Role: { Type: 'AWS::IAM::Role' } }, Description: 'Unapproved rewrite' }])),
    expectedRootFingerprint: templateFingerprint(root.template),
  });
  return { config, context, historical, source, bridge, native, root, writes, apply };
}

test('normal Reconcile does not create a legacy source foundation or bridge even with delivery enabled', () => {
  const { config, context } = fixture();
  expect(config.projects[0].delivery.enabled).toBe(true);
  const manifest = buildDeploymentManifest({ config, context, previous: [] });
  expect(manifest.targets.some((t) => t.purpose === 'project-foundation' || t.purpose === 'author-bridge')).toBe(false);
  expect(manifest.targets.some((t) => t.stackName === 'AppReposStack')).toBe(true);
});

test.each(['unchanged', 'disabled', 'removed'] as const)('ordinary reconciliation preserves recorded trust with delivery %s', async (mode) => {
  const f = fixture();
  const config = structuredClone(f.config);
  if (mode === 'disabled') config.projects[0].delivery.enabled = false;
  if (mode === 'removed') config.projects = [];
  const context = { ...f.context, active: selectActiveAccounts(config, f.context.inventory) };
  const manifest = buildDeploymentManifest({ config, context, previous: f.historical });
  const targets = manifest.targets.filter((t) => f.historical.some((previous) => previous.key === t.key));
  expect(targets).toEqual(f.historical.map((t) => ({ ...t, action: 'preserve' })));
  await f.apply(targets);
  expect(f.writes).toEqual([]);
});

test('preserving already deactivated bridges leaves native retirement evidence intact', async () => {
  const f = fixture('deactivate');
  const targets = f.historical.map((t) => ({ ...t, action: 'preserve' as const }));
  await f.apply(targets);
  expect(f.context.inventory.manifest.targets).toEqual(f.historical);
  expect(f.writes).toEqual([]);
});

test('persisting a desired manifest does not rewrite or omit historical bridge records', async () => {
  const f = fixture('deactivate');
  const inventory = f.context.inventory;
  let saved = f.root.template;
  await persistDeploymentManifest({ async read() { return f.root; }, async deploy(template) { saved = template; } }, {
    inventory, expectedFingerprint: templateFingerprint(saved), deployment: {
      identityWork: 'none', installationId: inventory.manifest.installation.installationId,
      targets: [{ ...f.bridge, action: 'preserve' }],
    },
  });
  expect(saved.Metadata?.OrgForgeInventory).toMatchObject({ targets: f.historical });
});

test.each(['project-foundation', 'author-bridge', 'relabeled bridge'] as const)('generic executor cannot deactivate a %s without cutover', async (kind) => {
  const f = fixture();
  const target = kind === 'project-foundation' ? f.source : kind === 'author-bridge' ? f.bridge : { ...f.bridge, purpose: 'source' as const };
  await expect(f.apply([{ ...target, action: 'deactivate' }])).rejects.toThrow(/cutover/);
  expect(f.writes).toEqual([]);
});

test('generic executor cannot rewrite legacy trust even when given a deploy template', async () => {
  const f = fixture('deactivate');
  await expect(f.apply([{ ...f.source, action: 'deploy' }])).rejects.toThrow(/cutover/);
  expect(f.writes).toEqual([]);
});

test('a missing legacy stack does not let normal reconciliation discard its pending native record', async () => {
  const f = fixture();
  const states = f.context.inventory.manifest.targetStates!;
  states[f.bridge.key] = { state: 'pending', template: f.native.get(f.bridge.key)!.template };
  f.native.delete(f.bridge.key);
  await expect(f.apply([{ ...f.bridge, action: 'preserve' }])).rejects.toThrow(/missing.*legacy/);
  expect(f.writes).toEqual([]);
  expect(states[f.bridge.key].state).toBe('pending');
});
