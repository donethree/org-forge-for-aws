import { expect, test } from 'vitest';
import { parseInventoryManifest } from '../lib/inventory/types.js';
import { manifestTemplate } from '../lib/inventory/manifest.js';
import { selectActiveAccounts } from '../lib/inventory/reconcile.js';
import { retirementFixture } from './fixtures/retirement.js';

test('native inventory accepts explicit retirement evidence and preserves old inventories without it', () => {
  const f = retirementFixture(); const raw = { ...f.live().manifest, retirements: { [f.accountId]: f.receipt } };
  expect(() => parseInventoryManifest(raw)).not.toThrow();
  expect(parseInventoryManifest(raw)).toMatchObject({ retirements: raw.retirements });
  expect(parseInventoryManifest(f.live().manifest)).not.toHaveProperty('retirements');
});

test.each(['foundation', 'foreign-key', 'wrong-stack-id', 'missing-proof', 'unfinished', 'not-deactivated'])('refuses invalid retirement authority: %s', (damage) => {
  const f = retirementFixture(); const raw = { ...structuredClone(f.live().manifest), retirements: { [f.accountId]: structuredClone(f.receipt) } };
  if (damage === 'foundation') raw.retirements[f.accountId].accountKey = 'foundation/org-infra';
  if (damage === 'foreign-key') raw.retirements[f.accountId].accountKey = 'project/foreign/beta';
  if (damage === 'wrong-stack-id') raw.retirements[f.accountId].targets[f.target.key].stackId = f.native.stackId.replace(f.accountId, '999999999999');
  if (damage === 'missing-proof') raw.retirements[f.accountId].targets = {};
  if (damage === 'unfinished') raw.targetStates![f.target.key].template = f.native.template;
  if (damage === 'not-deactivated') raw.targets![0].action = 'deploy';
  expect(() => parseInventoryManifest(raw)).toThrow();
});

test('a pending retirement blocks reenabling even while Organizations still says ACTIVE', () => {
  const f = retirementFixture(); (f.live().manifest as any).retirements = { [f.accountId]: f.receipt };
  expect(() => selectActiveAccounts(f.config, f.live())).toThrow(/retirement|retir/i);
});

test('retirement history may advance but cannot be forgotten, rewritten or regressed', () => {
  const f = retirementFixture(); const old = { ...f.live().manifest, retirements: { [f.accountId]: { ...f.receipt, state: 'closure-requested' as const } } };
  f.root().template.Metadata!.OrgForgeInventory = old;
  expect(() => manifestTemplate(f.root().template, { ...old, retirements: { [f.accountId]: { ...f.receipt, state: 'closed' } } } as any)).not.toThrow();
  for (const next of [f.live().manifest, { ...old, retirements: { [f.accountId]: f.receipt } },
    { ...old, retirements: { [f.accountId]: { ...old.retirements[f.accountId], targets: { [f.target.key]: { ...f.proof[f.target.key], templateFingerprint: 'f'.repeat(64) } } } } }]) {
    expect(() => manifestTemplate(f.root().template, next)).toThrow(/historical retirement/i);
  }
});
