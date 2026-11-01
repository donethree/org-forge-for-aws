import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ensureManagementStack, ensureDeploymentTrust } from '../lib/bootstrap/ensure-management-stack.js';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { initialManifest, manifestTemplate } from '../lib/inventory/manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { inventoryFixture } from './fixtures/inventory.js';
import synthetic from './fixtures/config.js';

const name = 'OrgForgeBootstrapStack';
const config = validateOrganizationConfig(synthetic);
function fixture(mode: 'create' | 'update' | 'no-changes', effect: 'enabled' | 'denied' | 'no-effect' = 'enabled') {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-protection-'));
  const raw = Template.fromStack(new OrgForgeBootstrapStack(new App(), name, { config, rootId: 'r-example' })).toJSON();
  const fresh = { ...raw, Resources: raw.Resources } as CfnTemplate;
  const manifest = initialManifest(inventoryFixture().installation, fresh);
  manifest.accounts['foundation/org-infra'].accountId = '222222222222';
  manifest.accounts['foundation/source'].accountId = '333333333333';
  let live: CfnTemplate | null = mode === 'create' ? null : manifestTemplate(fresh, manifest);
  writeFileSync(join(dir, `${name}.template.json`), JSON.stringify(fresh));
  let enabled: boolean | undefined = false;
  let stackName = name; let status = 'UPDATE_COMPLETE'; let pending = fresh;
  let changeSetHook = () => {};
  const events: string[] = [];
  const cfn = {
    async describeStacks() { events.push('read'); return { Stacks: live ? [{ StackName: stackName, StackStatus: status, EnableTerminationProtection: enabled,
      Outputs: [{ OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
        { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-infra' }, { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-apps' }] }] : [] }; },
    async getTemplate() { return { TemplateBody: JSON.stringify(live) }; },
    async createChangeSet(input: Record<string, unknown>) {
      events.push('changeset');
      changeSetHook();
      if (mode === 'no-changes') throw Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
      pending = JSON.parse(input.TemplateBody as string);
    },
    async executeChangeSet() { events.push('execute'); live = pending; },
    async waitFor(state: string) { events.push(state); },
    async updateTerminationProtection(input: { StackName: string; EnableTerminationProtection: boolean }) {
      expect(input).toEqual({ StackName: name, EnableTerminationProtection: true }); events.push('protect');
      if (effect === 'denied') throw new Error('AccessDenied: root protection');
      if (effect === 'enabled') enabled = true;
    },
  };
  return { dir, cfn, events, protected: () => enabled, setName(value: string) { stackName = value; }, setStatus(value: string) { status = value; },
    setProtection(value: boolean | undefined) { enabled = value; },
    onChangeSet(hook: () => void) { changeSetHook = hook; },
    run: () => ensureManagementStack({ cfn, synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }) },
      { config, rootId: 'r-example', installation: inventoryFixture().installation }) };
}

test.each(['create', 'update', 'no-changes'] as const)('native %s repairs and verifies actual root protection before returning foundation IDs', async (mode) => {
  const f = fixture(mode);
  try {
    const ids = await f.run();
    expect(ids.accountIds.orgInfra).toBe('222222222222');
    expect(f.protected()).toBe(true);
    expect(f.events.slice(f.events.indexOf('protect'))).toEqual(['protect', 'read']);
    if (mode === 'create') expect(f.events.indexOf('StackCreateComplete')).toBeLessThan(f.events.indexOf('protect'));
  } finally { rmSync(f.dir, { recursive: true }); }
});

test.each(['denied', 'no-effect'] as const)('protection %s cannot return a successful bootstrap/handoff', async (effect) => {
  const f = fixture('no-changes', effect);
  try {
    await expect((async () => { await f.run(); f.events.push('handoff'); })()).rejects.toThrow(/protect/i);
    expect(f.events).not.toContain('handoff');
  } finally { rmSync(f.dir, { recursive: true }); }
});

test('unknown protection state and foreign root name never authorize protection or native update', async () => {
  for (const damage of ['unknown-protection', 'foreign-name', 'nonterminal']) {
    const f = fixture('no-changes');
    try {
      if (damage === 'unknown-protection') f.setProtection(undefined);
      if (damage === 'foreign-name') f.setName('OtherRoot');
      if (damage === 'nonterminal') f.setStatus('UPDATE_IN_PROGRESS');
      await expect(f.run()).rejects.toThrow(/protect|root|stack|recovery/i);
      expect(f.events).not.toContain('protect');
      expect(f.events).not.toContain('execute');
    } finally { rmSync(f.dir, { recursive: true }); }
  }
});

test('a healthy protected rerun never disables or rewrites protection', async () => {
  const f = fixture('no-changes'); f.setProtection(true);
  try { await f.run(); expect(f.events).not.toContain('protect'); } finally { rmSync(f.dir, { recursive: true }); }
});

test('late trust handoff also refuses an unrepairable unprotected root', async () => {
  const f = fixture('update', 'denied');
  try {
    await expect(ensureDeploymentTrust(f.cfn, name, 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole')).rejects.toThrow(/protect/i);
    expect(f.events).not.toContain('execute');
  } finally { rmSync(f.dir, { recursive: true }); }
});

test('a no-change reconciliation rereads protection instead of trusting a stale pre-update flag', async () => {
  const f = fixture('no-changes'); f.setProtection(true);
  f.onChangeSet(() => f.setProtection(false));
  try {
    await f.run();
    expect(f.protected()).toBe(true);
    expect(f.events).toContain('protect');
  } finally { rmSync(f.dir, { recursive: true }); }
});
