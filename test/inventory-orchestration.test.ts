import { expect, test } from 'vitest';
import { applyInventoryTopology } from '../lib/inventory/apply-topology.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot, type CfnTemplate } from '../lib/inventory/types.js';
import { loadInventory } from '../lib/inventory/read-inventory.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { projectStackName } from '../lib/config/names.js';
import { selectNewProjectAccessKeys } from '../lib/project-access/plan.js';

function setup(crash = false) {
  const { manifest, snapshots } = inventorySnapshots();
  const template: CfnTemplate = { Resources: { LedgerAccount: { Type: 'AWS::Organizations::Account',
    Properties: { AccountName: 'ledger-beta', Email: 'ledger@example.com' }, DeletionPolicy: 'Retain' } },
    Outputs: { LedgerAccountId: { Value: { 'Fn::GetAtt': ['LedgerAccount', 'AccountId'] } } } };
  const identity = { key: 'project/ledger/beta', kind: 'project' as const, projectKey: 'ledger', envKey: 'beta',
    stackName: 'OrgForgeProjectLedgerStack', logicalId: 'LedgerAccount', outputKey: 'LedgerAccountId',
    accountName: 'ledger-beta', email: 'ledger@example.com' };
  const events: string[] = [];
  let creates = 0;
  const reader = { async readStack(name: string) { return snapshots[name] ?? null; },
    async listOwnedStackNames() { return Object.keys(snapshots); } };
  const deps = {
    readStack: reader.readStack,
    async loadInventory(): Promise<InventorySnapshot> { return (await loadInventory(reader, manifest.installation, 'steady'))!; },
    async persistInventory(next: InventoryManifest) {
      events.push(`checkpoint:${next.stacks.OrgForgeProjectLedgerStack?.state ?? 'none'}`);
      snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = structuredClone(next);
    },
    synthesize(inventory: InventorySnapshot) { return { templates: { OrgForgeProjectLedgerStack: template },
      identities: [...Object.values(inventory.accounts), identity], active: [] }; },
    async deploy(input: { stackName: string; templateBody: string; tags: Record<string, string> }) {
      expect(input.tags['org-forge:installation']).toBe('org-forge:111111111111:o-example');
      const current = parseInventoryManifest(snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory);
      expect(current.stacks[input.stackName]).toBeDefined();
      events.push(`deploy:${input.stackName}`);
      if (!snapshots[input.stackName]) creates++;
      snapshots[input.stackName] = { ...snapshots.OrgForgeProjectPaymentsStack, stackName: input.stackName,
        stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${input.stackName}/fixture`,
        template: JSON.parse(input.templateBody), outputs: { LedgerAccountId: '777777777777' }, physicalIds: { LedgerAccount: '777777777777' } };
      if (crash) { crash = false; throw new Error('process interrupted after native account creation'); }
    },
  };
  return { deps, events, snapshots, creates: () => creates };
}

test('checkpoints planned identity before native creation and verified ownership after it', async () => {
  const s = setup();
  const result = await applyInventoryTopology(s.deps);
  expect(s.events.indexOf('checkpoint:pending')).toBeLessThan(s.events.indexOf('deploy:OrgForgeProjectLedgerStack'));
  expect(s.events.at(-1)).toBe('checkpoint:owned');
  expect(result.accounts['project/ledger/beta'].accountId).toBe('777777777777');
});

test('fresh retry discovers account created before process failure instead of recreating it', async () => {
  const s = setup(true);
  await expect(applyInventoryTopology(s.deps)).rejects.toThrow(/interrupted/);
  const result = await applyInventoryTopology(s.deps);
  expect(s.creates()).toBe(1);
  expect(result.manifest.stacks.OrgForgeProjectLedgerStack.state).toBe('owned');
});

test('pipeline native path ignores stale generated IDs and never asks Git for authority', async () => {
  const f = nativePhase2Fixture();
  const result = await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks,
    previous: { managementAccountId: '999999999999', organizationId: 'o-stale', homeRegion: 'wrong', rootId: 'r-stale',
    ouIds: { infrastructure: '', applications: '' }, accountIds: { orgInfra: '' }, identityCenter: { instanceArn: '', identityStoreId: '' } } });
  expect(result.managementAccountId).toBe('111111111111');
  expect(result.accountIds.orgInfra).toBe('222222222222');
  expect(f.persisted.every((context: any) => context.generated.managementAccountId === '111111111111')).toBe(true);
});

test.each(['prod', 'sandbox'])('retry resumes a checkpointed %s account addition after a crash before native UPDATE', async (kind) => {
  const f = nativePhase2Fixture();
  const run = () => runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  await run();
  const owner = 'OrgForgeProjectPaymentsStack';
  const before = structuredClone(f.native.get(`management/111111111111/us-west-2/${owner}`)!);
  if (kind === 'prod') {
    f.config.projects[0].environments.prod = { enabled: true, accountName: 'payments-prod', email: 'aws+payments-prod@example.com' };
  } else f.config.projects[0].environments.sandbox = [{ name: 'dev', enabled: true, accountName: 'payments-dev', email: 'aws+payments-dev@example.com' }];
  const deploy = f.deps.deployInventoryStack;
  let crash = true;
  f.deps.deployInventoryStack = async (input) => {
    if (input.stackName === owner && crash) { crash = false; throw new Error('crash before native UPDATE'); }
    await deploy(input);
  };
  await expect(run()).rejects.toThrow('crash before native UPDATE');
  const checkpoint = await f.loadNative();
  expect(checkpoint.manifest.stacks[owner].state).toBe('owned');
  expect(f.native.get(`management/111111111111/us-west-2/${owner}`)!.template).toEqual(before.template);
  const pendingKey = kind === 'prod' ? 'project/payments/prod' : 'project/payments/dev';
  expect(checkpoint.accounts[pendingKey].accountId).toBeUndefined();
  const result = await run();
  expect(result.accountIds.projects!.payments[kind === 'prod' ? 'prod' : 'dev']).toMatch(/^\d{12}$/);
  const after = await f.loadNative();
  expect(after.manifest.stacks[owner].state).toBe('owned');
  expect([...selectNewProjectAccessKeys(after, ['payments'])]).toEqual(['payments']);
  expect(after.manifest.stacks[owner].templateVersion).toBeUndefined();
  expect(after.manifest.stacks[owner].template).toBeUndefined();
  for (const [id, physical] of Object.entries(before.physicalIds)) expect(after.stacks[owner].physicalIds[id]).toBe(physical);
});

test('an empty project is marked at native creation, resumes without re-creation and does not enroll', async () => {
  const f = nativePhase2Fixture();
  f.config.projects.push({ key: 'manuals', templateVersion: '1.0', environments: {}, scps: [] });
  const name = projectStackName('manuals');
  const deploy = f.deps.deployInventoryStack;
  f.deps.deployInventoryStack = async (input) => {
    await deploy(input);
    if (input.stackName === name) throw new Error('crash after creation');
  };
  const run = () => runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  await expect(run()).rejects.toThrow('crash after creation');
  const pending = await f.loadNative();
  expect(pending.manifest.stacks[name]).toMatchObject({ state: 'pending', templateVersion: '1.0', accountKeys: [] });
  expect([...selectNewProjectAccessKeys(pending, ['manuals'])]).toEqual([]);
  await run();
  const owned = await f.loadNative();
  expect(owned.manifest.stacks[name]).toMatchObject({ state: 'owned', templateVersion: '1.0', accountKeys: [] });
  expect([...selectNewProjectAccessKeys(owned, ['payments', 'manuals'])]).toEqual(['payments']);
  expect(f.writes.filter((write) => write === `deploy:${name}`)).toHaveLength(1);
});

test('phase2 resumes a project with an account created before its owner checkpoint', async () => {
  const f = nativePhase2Fixture();
  f.config.projects.push({ key: 'ledger', templateVersion: '1.0', scps: [],
    environments: { beta: { enabled: true, accountName: 'ledger-beta', email: 'ledger-beta@example.com' } } });
  const name = projectStackName('ledger');
  const deploy = f.deps.deployInventoryStack;
  f.deps.deployInventoryStack = async (input) => {
    await deploy(input);
    if (input.stackName === name) throw new Error('crash after ledger creation');
  };
  const run = () => runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  await expect(run()).rejects.toThrow('crash after ledger creation');
  const pending = await f.loadNative();
  expect(pending.manifest.stacks[name].state).toBe('pending');
  const accountId = pending.accounts['project/ledger/beta'].accountId;
  expect(accountId).toMatch(/^\d{12}$/);
  expect([...selectNewProjectAccessKeys(pending, ['ledger'])]).toEqual([]);
  const result = await run();
  expect(result.accountIds.projects!.ledger.beta).toBe(accountId);
  expect(f.writes.filter((write) => write === `deploy:${name}`)).toHaveLength(1);
  expect([...selectNewProjectAccessKeys(await f.loadNative(), ['ledger'])]).toEqual(['ledger']);
});
