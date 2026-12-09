import { expect, test, vi } from 'vitest';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import { importPipelineMode, selectImportBootstrapMode, runImportAction } from '../lib/imports/pipeline-gate.js';

const legacy = parsePipelineBinding({ version: 1, installationId: 'org-forge:111111111111:o-example123',
  managementAccountId: '111111111111', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', repositoryName: 'organization' });
const fresh = { ...legacy, importControl: 'automatic-v1' as const };
const account = { accountId: '123456789012', key: 'legacy', ouName: 'Legacy' };

test('omitted and empty lists do not initialize any import dependencies in either mode', async () => {
  for (const binding of [legacy, fresh]) {
    expect(importPipelineMode(binding, [])).toBe('skip');
    expect(importPipelineMode(binding)).toBe('skip');
    expect(await runImportAction({} as never, { identity: { enabled: false, permissions: { diagnostics: { enabled: false } } } }, binding)).toEqual({ ready: [], failed: [] });
  }
  expect(Object.hasOwn(legacy, 'importControl')).toBe(false);
  expect(parsePipelineBinding(JSON.stringify(fresh))).toEqual(fresh);
  expect(importPipelineMode(legacy, [account])).toBe('manual');
  expect(importPipelineMode(fresh, [account])).toBe('automatic');
});

test('only fresh bootstrap creates the capability; a legacy pipeline is not retrofitted', () => {
  expect(selectImportBootstrapMode({ controlInstalled: false, pipelineInstalled: false })).toBe('install');
  expect(selectImportBootstrapMode({ controlInstalled: true, pipelineInstalled: false })).toBe('resume');
  expect(selectImportBootstrapMode({ controlInstalled: false, pipelineInstalled: true })).toBe('legacy');
  expect(selectImportBootstrapMode({ controlInstalled: true, pipelineInstalled: true, pipelineClaimsAutomatic: false })).toBe('legacy');
  expect(() => selectImportBootstrapMode({ controlInstalled: false, pipelineInstalled: true, pipelineClaimsAutomatic: true })).toThrow();
});

test('legacy reconciliation passes only manual mode to the runtime', async () => {
  const open = vi.fn(async () => ({ qualify: async () => { throw new Error('legacy prerequisites missing'); } }) as never);
  const out = await runImportAction({ open }, { importedAccounts: [account], identity: { enabled: false, permissions: { diagnostics: { enabled: false } } } }, legacy);
  expect(open).toHaveBeenCalledExactlyOnceWith('manual');
  expect(out.ready).toEqual([]);
});
