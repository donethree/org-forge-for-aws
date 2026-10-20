import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import example from '../config/organization.config.example.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { parseInventoryManifest, type InventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { sharingMemory } from './fixtures/sharing-memory.js';
import { sharingResources, CONSUMER_A, CONSUMER_B } from './fixtures/sharing.js';

function setup(denied = false) {
  const { manifest, snapshots } = inventorySnapshots();
  const native = parseInventoryManifest(manifest);
  native.accounts['foundation/images'] = { key: 'foundation/images', kind: 'foundation', stackName: 'OrgForgeFoundationStack',
    logicalId: 'ImagesAccount', outputKey: 'ImagesAccountId', accountName: example.foundation.images.accountName,
    email: `aws+${example.foundation.images.accountName}@example.com`, accountId: '555555555555' };
  native.stacks.OrgForgeFoundationStack = { state: 'owned', accountKeys: ['foundation/images'] };
  snapshots.OrgForgeFoundationStack = { ...structuredClone(snapshots.OrgForgeProjectPaymentsStack), stackName: 'OrgForgeFoundationStack',
    template: { Resources: { ImagesAccount: { Type: 'AWS::Organizations::Account', Properties: {
      AccountName: native.accounts['foundation/images'].accountName, Email: native.accounts['foundation/images'].email } } } },
    outputs: { ImagesAccountId: '555555555555' }, physicalIds: { ImagesAccount: '555555555555' } };
  snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = native;
  Object.assign(snapshots.OrgForgeBootstrapStack.outputs, { RootId: 'r-example', InfrastructureOuId: 'ou-infra', ApplicationsOuId: 'ou-apps' });
  const config = validateOrganizationConfig({ ...example, projects: [], identity: { ...example.identity, enabled: false },
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false }, images: { ...example.foundation.images, enabled: false } } });
  const tag = createHash('sha256').update(native.installation.installationId).digest('hex').slice(0, 16);
  const resources = sharingResources();
  for (const resource of resources) {
    resource.tags = { 'org-forge:sharing-owner': tag, [`org-forge:share:${CONSUMER_A}`]: 'active' };
    resource.grants = [CONSUMER_A, CONSUMER_B];
  }
  const memory = sharingMemory(resources);
  const factory = vi.fn(async () => ({ describeRequested: async () => [],
    discoverManaged: async () => { if (denied) throw new Error('AccessDenied'); return memory.resources(); }, writer: memory.writer }));
  const verify = vi.fn(async () => ({ ok: true, failures: [] as string[] }));
  const deps = {
    async loadInventory(): Promise<InventorySnapshot> {
      const current = parseInventoryManifest(snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory);
      return { manifest: current, accounts: current.accounts, stacks: snapshots,
        accountStates: Object.fromEntries(Object.values(current.accounts).map((a) => [a.accountId!, 'ACTIVE'])) };
    },
    async persistInventory(next: InventoryManifest) { snapshots.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = next; },
    async deployInventoryStack(input: { stackName: string; templateBody: string }) { snapshots[input.stackName].template = JSON.parse(input.templateBody); },
    async preflight() { return { ok: true, warnings: [], failures: [] }; }, async checkStable() {}, synthStacks() { return []; },
    async deploy() { return {}; }, async discover() { return { organizationId: 'o-example', rootId: 'r-example', instances: [] }; },
    async persist() {}, async init() {}, async memberDeploy() { return {}; },
    async memberOutputs() { return { OrgForgeAccessStack: { GroupIdOrgAdmins: 'g-fixture',
      PermissionSetOrganizationAdminArn: 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456' } }; },
    imagesEc2: factory, verifyOrg: verify,
  };
  return { config, deps, memory, factory, verify };
}

test('disabling images cleans managed grants in the historical account while preserving its inventory identity', async () => {
  const s = setup();
  const generated = await runPhase2(s.deps, { config: s.config, previous: null });
  expect(s.factory).toHaveBeenCalledExactlyOnceWith('555555555555');
  expect(generated.accountIds.images).toBeUndefined();
  expect(generated.inventory?.accounts['foundation/images'].accountId).toBe('555555555555');
  for (const resource of s.memory.resources()) {
    expect(resource.grants).toEqual([CONSUMER_B]);
    expect(resource.tags).toEqual({});
  }
  expect(s.verify).toHaveBeenCalledOnce();
});

test('images-disable discovery failures abort readiness rather than reporting inactive completion', async () => {
  const s = setup(true);
  await expect(runPhase2(s.deps, { config: s.config, previous: null })).rejects.toThrow('AccessDenied');
  expect(s.verify).not.toHaveBeenCalled();
  expect(s.memory.writes).toEqual([]);
});
