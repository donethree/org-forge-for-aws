import { createHash } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { parseInventoryManifest } from '../lib/inventory/types.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { sharingMemory } from './fixtures/sharing-memory.js';
import { sharingResources, CONSUMER_A, CONSUMER_B } from './fixtures/sharing.js';

function setup(denied = false) {
  const f = nativePhase2Fixture();
  const native = parseInventoryManifest(f.root().template.Metadata!.OrgForgeInventory);
  native.accounts['foundation/images'] = { key: 'foundation/images', kind: 'foundation', stackName: 'OrgForgeFoundationStack',
    logicalId: 'ImagesAccount', outputKey: 'ImagesAccountId', accountName: f.config.foundation.images.accountName,
    email: `aws+${f.config.foundation.images.accountName}@example.com`, accountId: '555555555555' };
  native.stacks.OrgForgeFoundationStack = { state: 'owned', accountKeys: ['foundation/images'] };
  f.native.set('management/111111111111/us-west-2/OrgForgeFoundationStack', { ...structuredClone(f.root()), stackName: 'OrgForgeFoundationStack',
    stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeFoundationStack/native',
    template: { Resources: { ImagesAccount: { Type: 'AWS::Organizations::Account', Properties: {
      AccountName: native.accounts['foundation/images'].accountName, Email: native.accounts['foundation/images'].email } } } },
    outputs: { ImagesAccountId: '555555555555' }, physicalIds: { ImagesAccount: '555555555555' } });
  f.root().template.Metadata!.OrgForgeInventory = native;
  const config = { ...f.config, projects: [] };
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
  const deps = { ...f.deps, imagesEc2: factory, verifyOrg: verify };
  return { config, deps, memory, factory, verify, extraManagementStacks: f.extraManagementStacks };
}

test('disabling images cleans managed grants in the historical account while preserving its inventory identity', async () => {
  const s = setup();
  const generated = await runPhase2(s.deps, { config: s.config, previous: null, extraManagementStacks: s.extraManagementStacks });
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
  await expect(runPhase2(s.deps, { config: s.config, previous: null, extraManagementStacks: s.extraManagementStacks })).rejects.toThrow('AccessDenied');
  expect(s.verify).not.toHaveBeenCalled();
  expect(s.memory.writes).toEqual([]);
});
