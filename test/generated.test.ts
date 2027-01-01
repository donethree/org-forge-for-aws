import { expect, test } from 'vitest';
import { parseGeneratedConfig, resolveConfig, selectRootId } from '../lib/config/generate.js';
import checkoutGenerated from '../config/organization.generated.js';
import example from './fixtures/config.js';

function validGenerated() {
  return {
    managementAccountId: '111111111111',
    organizationId: 'o-abc123def4',
    rootId: 'r-ab12',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-ab12-11111111', applications: 'ou-ab12-22222222' },
    accountIds: { orgInfra: '222222222222' },
    identityCenter: { instanceArn: '', identityStoreId: '' },
  };
}

test('checked-out generated config parses', () => {
  expect(() => parseGeneratedConfig(checkoutGenerated)).not.toThrow();
});

test('a generated source ID is no longer part of the strict projection', () => {
  const generated = validGenerated();
  expect(() => parseGeneratedConfig({ ...generated, accountIds: { ...generated.accountIds, source: '333333333333' } })).toThrow(/source/i);
});

test('resolve without generated (bootstrap path)', () => {
  const resolved = resolveConfig(example, null, { allowMissingGenerated: true });
  expect(resolved.generated).toBeNull();
  expect(resolved.input.organizationName).toBe('example-org');
});

test('resolve requires generated downstream', () => {
  expect(() => resolveConfig(example, null, { allowMissingGenerated: false })).toThrow(/generated/i);
});

test('resolve accepts complete generated', () => {
  const resolved = resolveConfig(example, validGenerated(), {
    allowMissingGenerated: false,
    callerAccountId: '111111111111',
  });
  expect(resolved.generated?.accountIds.orgInfra).toBe('222222222222');
});

test('caller mismatch fails closed', () => {
  expect(() =>
    resolveConfig(example, validGenerated(), { allowMissingGenerated: false, callerAccountId: '999999999999' }),
  ).toThrow(/mismatch/i);
});

test('empty-string account IDs throw when generated required', () => {
  const generated = { ...validGenerated(), accountIds: { orgInfra: '' } };
  expect(() =>
    resolveConfig(example, generated, { allowMissingGenerated: false }),
  ).toThrow(/incomplete/i);
});

test('selectRootId uses the discovered root', () => {
  expect(selectRootId(validGenerated()).rootId).toBe('r-ab12');
  expect(selectRootId(validGenerated()).usedPlaceholder).toBe(false);
});

test('writeDiscoveredGenerated writes parseable pre-deploy file', async () => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { writeDiscoveredGenerated } = await import('../lib/config/generate.js');
  const file = join(mkdtempSync(join(tmpdir(), 'org-forge-disc-')), 'organization.generated.ts');
  const written = writeDiscoveredGenerated(file, {
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-ab12',
    homeRegion: 'us-west-2',
  });
  expect(written.rootId).toBe('r-ab12');
  expect(written.accountIds).toEqual({ orgInfra: '' });
  expect(readFileSync(file, 'utf8')).toContain('r-ab12');
});

test('selectRootId falls back loudly on missing or empty root', () => {
  for (const generated of [null, { ...validGenerated(), rootId: '' }]) {
    const selected = selectRootId(generated);
    expect(selected.usedPlaceholder).toBe(true);
    expect(selected.rootId).toBe('r-placeholder');
  }
});

test('formatGeneratedConfig round-trips', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { formatGeneratedConfig, parseGeneratedConfig } = await import('../lib/config/generate.js');
  const text = formatGeneratedConfig({
    managementAccountId: '111111111111',
    organizationId: 'o-x',
    rootId: 'r-x',
    homeRegion: 'us-west-2',
    ouIds: { infrastructure: 'ou-i', applications: 'ou-a' },
    accountIds: { orgInfra: '222222222222' },
    identityCenter: { instanceArn: '', identityStoreId: '' },
  });
  expect(text).toContain('do not edit by hand');
  const file = join(mkdtempSync(join(tmpdir(), 'org-forge-gen-')), 'organization.generated.ts');
  writeFileSync(file, text);
  const reparsed = (await import(pathToFileURL(file).href)).default;
  expect(() => parseGeneratedConfig(reparsed)).not.toThrow();
  expect(reparsed.accountIds).toEqual({ orgInfra: '222222222222' });
});
