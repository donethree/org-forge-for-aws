import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { generatedFromInventory, parseLiveContext } from '../lib/config/live-context.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

function context() {
  const { manifest, snapshots } = inventorySnapshots();
  snapshots.OrgForgeBootstrapStack.outputs = { ...snapshots.OrgForgeBootstrapStack.outputs,
    RootId: 'r-example', InfrastructureOuId: 'ou-example-infra', ApplicationsOuId: 'ou-example-apps' };
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), stacks: snapshots,
    accounts: parseInventoryManifest(manifest).accounts, accountStates: {
      '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE',
    } };
  const config = validateOrganizationConfig({ ...example, projects: [], foundation: { ...example.foundation,
    dns: { ...example.foundation.dns, enabled: false } } });
  const generated = generatedFromInventory({ config, inventory, identityCenter: { instanceArn: 'arn:fixture', identityStoreId: 'd-fixture',
    permissionSetArns: { OrganizationAdmin: 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456' } } });
  return { version: 1, inventory, active: [
    { key: 'foundation/org-infra', accountId: '222222222222', regions: ['us-west-2'] },
    { key: 'foundation/source', accountId: '333333333333', regions: ['us-west-2'] },
  ], generated };
}

test('generated IDs are disposable active projections and retain historical protection separately', () => {
  const c = context();
  expect(c.generated.managementAccountId).toBe('111111111111');
  expect(c.generated.rootId).toBe('r-example');
  expect(c.generated.accountIds.projects).toEqual({});
  expect(c.generated.inventory?.accounts['project/payments/beta'].accountId).toBe('666666666666');
  expect(parseLiveContext(JSON.parse(JSON.stringify(c))).inventory.accounts['project/payments/beta'].accountId).toBe('666666666666');
});

test.each(['management', 'active-id', 'historical-id', 'active-projection', 'version'])('refuses corrupted disposable context: %s', (field) => {
  const c: any = context();
  if (field === 'management') c.generated.managementAccountId = '999999999999';
  if (field === 'active-id') c.active[0].accountId = '999999999999';
  if (field === 'historical-id') c.inventory.accounts['project/payments/beta'].accountId = '999999999999';
  if (field === 'active-projection') c.generated.accountIds.projects = { payments: { beta: '666666666666' } };
  if (field === 'version') c.version = 2;
  expect(() => parseLiveContext(c)).toThrow();
});

test('real offline CDK composer uses the disposable context rather than stale checked-in IDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-context-'));
  try {
    const path = join(dir, 'context.json');
    writeFileSync(path, JSON.stringify(context()), { mode: 0o600 });
    execFileSync('pnpm', ['exec', 'tsx', 'bin/organization.ts'], {
      env: { ...process.env, ORG_FORGE_LIVE_CONTEXT: path, CDK_OUTDIR: join(dir, 'synth'), AWS_EC2_METADATA_DISABLED: 'true' },
      stdio: 'pipe', timeout: 60_000,
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'synth', 'manifest.json'), 'utf8'));
    expect(manifest.artifacts.OrganizationSourceStack.environment).toBe('aws://222222222222/us-west-2');
    const template = readFileSync(join(dir, 'synth', 'OrganizationSourceStack.template.json'), 'utf8');
    expect(template).toContain('organization');
  } finally { rmSync(dir, { recursive: true }); }
}, 65_000);

test('explicit bootstrap-only synthesis does not require not-yet-created identity ownership', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-bootstrap-synth-'));
  try {
    const path = join(dir, 'context.json');
    const c = context();
    delete c.generated.identityCenter.permissionSetArns;
    writeFileSync(path, JSON.stringify(c));
    const env = { ...process.env, ORG_FORGE_LIVE_CONTEXT: path, CDK_OUTDIR: join(dir, 'synth'), AWS_EC2_METADATA_DISABLED: 'true' };
    expect(() => execFileSync('pnpm', ['exec', 'tsx', 'bin/organization.ts'], { env, stdio: 'pipe', timeout: 60_000 })).toThrow();
    execFileSync('pnpm', ['exec', 'tsx', 'bin/organization.ts'], {
      env: { ...env, CDK_CONTEXT_JSON: JSON.stringify({ orgForgeBootstrap: true }) }, stdio: 'pipe', timeout: 60_000,
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'synth', 'manifest.json'), 'utf8'));
    expect(Object.entries(manifest.artifacts).filter(([, a]: any) => a.type === 'aws:cloudformation:stack').map(([name]) => name).sort())
      .toEqual(['OrgForgeBillingStack', 'OrgForgeBootstrapStack']);
  } finally { rmSync(dir, { recursive: true }); }
}, 130_000);
