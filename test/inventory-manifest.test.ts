import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import example from './fixtures/config.js';
import { rootTemplate } from './fixtures/rendering.js';
import { initialManifest, registerPending, promoteOwned, manifestTemplate, persistManifest, templateFingerprint } from '../lib/inventory/manifest.js';
import { parseInventoryManifest, type CfnTemplate, type AccountIdentity } from '../lib/inventory/types.js';
import { inventoryFixture, inventorySnapshots } from './fixtures/inventory.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { ensureManagementStack, ensureDeploymentTrust } from '../lib/bootstrap/ensure-management-stack.js';
import { projectStackName } from '../lib/config/names.js';
import { missingRoot } from './fixtures/genesis-native.js';

function pending() {
  const m = parseInventoryManifest(inventoryFixture());
  const identity: AccountIdentity = { key: 'project/ledger/beta', kind: 'project', projectKey: 'ledger', envKey: 'beta',
    stackName: 'OrgForgeProjectLedgerStack', logicalId: 'BetaAccount', outputKey: 'BetaAccountId',
    accountName: 'ledger-beta', email: 'aws+ledger-beta@example.com' };
  const template: CfnTemplate = {
    Resources: { BetaAccount: { Type: 'AWS::Organizations::Account', Properties: { AccountName: identity.accountName, Email: identity.email } } },
    Outputs: { BetaAccountId: { Value: { 'Fn::GetAtt': ['BetaAccount', 'AccountId'] } } },
  };
  return { m, identity, template };
}

test('initial manifest registers original bootstrap identities without embedding the root template', () => {
  const m = initialManifest(inventoryFixture().installation, rootTemplate());
  expect(m.stacks).toEqual({});
  expect(m.accounts['foundation/source'].email).toBe('aws+source@example.com');
  expect(m.accounts['foundation/org-infra'].accountId).toBeUndefined();
  expect(m).not.toHaveProperty('portalBaseline');
});

test('only matching native creation coordinates produce a strict immutable baseline', () => {
  const installation = inventoryFixture().installation;
  const fresh = rootTemplate();
  const legacy = initialManifest(installation, fresh);
  const fact = { managementAccountId: installation.managementAccountId, organizationId: installation.organizationId, rootId: 'r-example' };
  const marker = { version: 1, kind: 'organization-created', rootId: 'r-example' } as const;
  const marked = initialManifest(installation, fresh, fact);
  expect(marked.portalBaseline).toEqual(marker);
  expect(() => initialManifest(installation, fresh, { ...fact, organizationId: 'o-other' })).toThrow();
  expect(() => initialManifest(installation, fresh, { ...fact, rootId: 'r-other' })).toThrow();
  for (const invalid of [{ ...marker, installed: true }, { ...marker, version: 2 }, { ...marker, rootId: 'r-' }, null, true]) {
    expect(() => parseInventoryManifest({ ...legacy, portalBaseline: invalid })).toThrow();
  }
  const legacyRoot = manifestTemplate(fresh, legacy);
  expect(() => manifestTemplate(legacyRoot, marked)).toThrow(/baseline/i);
  expect(() => manifestTemplate(fresh, marked)).toThrow(/baseline/i);
  const markedRoot = { ...legacyRoot, Metadata: { ...legacyRoot.Metadata, OrgForgeInventory: marked } };
  expect(() => manifestTemplate(markedRoot, legacy)).toThrow(/baseline/i);
  expect(() => manifestTemplate(markedRoot, { ...marked, portalBaseline: { ...marker, rootId: 'r-other' } })).toThrow(/baseline/i);
  expect(manifestTemplate(markedRoot, marked).Metadata?.OrgForgeInventory).toEqual(marked);
});

test('pending registration preserves historical identities and refuses conflicting retry intent', () => {
  const { m, identity, template } = pending();
  const result = registerPending(m, { [identity.stackName]: template }, [identity]);
  expect(result.accounts['foundation/source'].accountId).toBe('333333333333');
  expect(result.stacks[identity.stackName].state).toBe('pending');
  expect(m.stacks[identity.stackName]).toBeUndefined();
  expect(() => registerPending(result, { [identity.stackName]: template }, [{ ...identity, email: 'other@example.com' }]))
    .toThrow(/identity|intent/i);
  const changed = structuredClone(template); changed.Resources.BetaAccount.Properties!.Email = 'other@example.com';
  expect(() => registerPending(result, { [identity.stackName]: changed }, [identity])).toThrow(/intent|identity/i);
});

test('fresh project provenance survives promotion and ordinary retries', () => {
  const { m, identity, template } = pending();
  const name = identity.stackName = projectStackName('ledger');
  const registered = registerPending(m, { [name]: template }, [identity], new Set([name]));
  expect(registered.stacks[name].templateVersion).toBe('1.0');
  const snapshot = { ...inventorySnapshots().snapshots.OrgForgeProjectPaymentsStack, stackName: name,
    stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/fixture`, template,
    outputs: { BetaAccountId: '777777777777' }, physicalIds: { BetaAccount: '777777777777' } };
  const owned = promoteOwned(registered, [snapshot]);
  expect(owned.stacks[name]).toEqual({ state: 'owned', accountKeys: [identity.key], templateVersion: '1.0' });
  expect(registerPending(owned, {}, []).stacks[name]).toEqual(owned.stacks[name]);
});

test('an owned historical project cannot be reclassified by an update or a root edit', () => {
  const { manifest: raw, snapshots } = inventorySnapshots();
  const manifest = parseInventoryManifest(raw);
  const name = projectStackName('manuals');
  manifest.stacks[name] = { state: 'owned', accountKeys: [] };
  const template = { Resources: { OU: { Type: 'AWS::Organizations::OrganizationalUnit' } } };
  expect(() => registerPending(manifest, { [name]: template }, [], new Set([name]))).toThrow(/creation|provenance/);
  const altered = structuredClone(manifest);
  altered.stacks[name] = { ...altered.stacks[name], templateVersion: '1.0' };
  const root = { ...snapshots.OrgForgeBootstrapStack.template, Metadata: { OrgForgeInventory: manifest } };
  expect(() => manifestTemplate(root, altered)).toThrow(/provenance/);
});

test('promotion requires proven physical IDs and discards redundant planned templates', () => {
  const { m, identity, template } = pending();
  const registered = registerPending(m, { [identity.stackName]: template }, [identity]);
  const base = inventorySnapshots().snapshots.OrgForgeProjectPaymentsStack;
  const snapshot = { ...base, stackName: identity.stackName,
    stackId: `arn:aws:cloudformation:us-west-2:111111111111:stack/${identity.stackName}/fixture`, template,
    outputs: { BetaAccountId: '777777777777' }, physicalIds: { BetaAccount: '777777777777' } };
  expect(() => promoteOwned(registered, [{ ...snapshot, outputs: { BetaAccountId: '' } }])).toThrow();
  const result = promoteOwned(registered, [snapshot]);
  expect(result.stacks[identity.stackName]).toEqual({ state: 'owned', accountKeys: [identity.key] });
  expect(result.accounts[identity.key].accountId).toBe('777777777777');
});

test('adding an account to an owned stack records update intent without permitting stack recreation', () => {
  const m = parseInventoryManifest(inventoryFixture());
  const original = inventorySnapshots().snapshots.OrgForgeProjectPaymentsStack.template;
  const template = structuredClone(original);
  template.Resources.ProdAccount = { Type: 'AWS::Organizations::Account', Properties: { AccountName: 'payments-prod', Email: 'prod@example.com' } };
  const identity: AccountIdentity = { key: 'project/payments/prod', kind: 'project', projectKey: 'payments', envKey: 'prod',
    stackName: 'OrgForgeProjectPaymentsStack', logicalId: 'ProdAccount', outputKey: 'ProdAccountId',
    accountName: 'payments-prod', email: 'prod@example.com' };
  const result = registerPending(m, { OrgForgeProjectPaymentsStack: template }, [identity]);
  expect(result.stacks.OrgForgeProjectPaymentsStack.state).toBe('owned');
  expect(result.accounts['project/payments/prod'].accountId).toBeUndefined();
  expect(result.accounts['project/payments/beta'].accountId).toBe('666666666666');
});

test('manifest update changes a real OU tag while preserving narrowed trust and outputs', () => {
  const root = rootTemplate();
  const role = Object.values(root.Resources).find((r) => r.Properties?.RoleName === 'OrgForgeDeploymentRole')!;
  role.Properties!.AssumeRolePolicyDocument = { Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole' } }] };
  const original = structuredClone(root);
  const m = initialManifest(inventoryFixture().installation, root);
  const updated = manifestTemplate(root, m);
  const ouRef = ((root.Outputs!.ApplicationsOuId as any).Value as { Ref: string }).Ref;
  expect((updated.Resources[ouRef].Properties!.Tags as any[]).find((t) => t.Key === 'org-forge:inventory-revision')?.Value)
    .toMatch(/^[a-f0-9]{64}$/);
  const updatedRole = Object.values(updated.Resources).find((r) => r.Properties?.RoleName === 'OrgForgeDeploymentRole')!;
  expect(updatedRole).toEqual(role);
  expect(updated.Outputs).toEqual(root.Outputs);
  expect(root).toEqual(original);
  expect(updated.Metadata!.OrgForgeInventory).toEqual(m);
});

test('manifest persistence refuses overlapping updates and does not write an unchanged root', async () => {
  const root = rootTemplate(); const m = initialManifest(inventoryFixture().installation, root);
  const template = manifestTemplate(root, m);
  const snapshot = { ...inventorySnapshots().snapshots.OrgForgeBootstrapStack, template };
  const writes: CfnTemplate[] = [];
  const deps = { async read() { return snapshot; }, async deploy(t: CfnTemplate) { writes.push(t); } };
  await persistManifest(deps, templateFingerprint(template), m);
  expect(writes).toEqual([]);
  await expect(persistManifest(deps, 'stale-fingerprint', m)).rejects.toThrow(/changed|concurrent/i);
  expect(writes).toEqual([]);
});

test.each(['bytes', 'resources', 'outputs'])('refuses %s capacity overflow without a TemplateURL fallback', (kind) => {
  const root = rootTemplate(); const m = initialManifest(inventoryFixture().installation, root);
  if (kind === 'bytes') root.Description = 'é'.repeat(26_000);
  if (kind === 'resources') for (let n = 0; n <= 500; n++) root.Resources[`Extra${n}`] = { Type: 'AWS::Organizations::OrganizationalUnit' };
  if (kind === 'outputs') for (let n = 0; n <= 200; n++) root.Outputs![`Extra${n}`] = { Value: 'x' };
  expect(() => manifestTemplate(root, m)).toThrow(/capacity|limit/i);
});

test('initial native stack creation stamps authority and stack ownership tags before execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-inventory-'));
  try {
    writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(rootTemplate()));
    let reads = 0;
    const creates: Record<string, unknown>[] = [];
    await ensureManagementStack({ synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }), cfn: {
      async describeStacks() { if (reads++ === 0) throw missingRoot(); return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'CREATE_COMPLETE', EnableTerminationProtection: true, Outputs: [
        { OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
        { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-example-infra' }, { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-example-apps' },
      ] }] }; },
      async createChangeSet(input) { creates.push(input); }, async executeChangeSet() {}, async waitFor() {},
    } }, { config: validateOrganizationConfig(example), rootId: 'r-test1234', installation: inventoryFixture().installation });
    expect(creates[0].Tags).toEqual([{ Key: 'org-forge:installation', Value: 'org-forge:111111111111:o-example' }]);
    expect(JSON.parse(creates[0].TemplateBody as string).Metadata.OrgForgeInventory.accounts['foundation/source'].email)
      .toBe('aws+source@example.com');
  } finally { rmSync(dir, { recursive: true }); }
});

test('bootstrap update keeps existing inventory and narrowed trust instead of resetting from a fresh synth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-rerun-'));
  try {
    const fresh = rootTemplate();
    const deployed = manifestTemplate(fresh, initialManifest(inventoryFixture().installation, fresh));
    const role = Object.values(deployed.Resources).find((r) => r.Properties?.RoleName === 'OrgForgeDeploymentRole')!;
    role.Properties!.AssumeRolePolicyDocument = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole',
      Principal: { AWS: 'arn:aws:iam::222222222222:root' },
      Condition: { StringEquals: { 'aws:PrincipalArn': 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole' } } }] };
    writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(fresh));
    const changes: Record<string, unknown>[] = [];
    await ensureManagementStack({ synthDir: dir, run: async () => ({ stdout: '', exitCode: 0 }), cfn: {
      async getTemplate() { return { TemplateBody: JSON.stringify(deployed) }; },
      async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: [
        { OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
        { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-example-infra' }, { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-example-apps' },
      ] }] }; },
      async createChangeSet(input) { changes.push(input); }, async executeChangeSet() {}, async waitFor() {},
    } }, { config: validateOrganizationConfig(example), rootId: 'r-test1234', installation: inventoryFixture().installation });
    const submitted = JSON.parse(changes[0].TemplateBody as string);
    expect(submitted.Metadata.OrgForgeInventory).toEqual(deployed.Metadata!.OrgForgeInventory);
    expect(Object.values(submitted.Resources).find((r: any) => r.Properties?.RoleName === 'OrgForgeDeploymentRole'))
      .toEqual(role);
  } finally { rmSync(dir, { recursive: true }); }
});

test('late handoff updates the live template rather than overwriting inventory from stale cdk.out', async () => {
  const root = rootTemplate();
  const deployed = manifestTemplate(root, initialManifest(inventoryFixture().installation, root));
  const changes: Record<string, unknown>[] = [];
  await ensureDeploymentTrust({
    async getTemplate() { return { TemplateBody: JSON.stringify(deployed) }; },
    async describeStacks() { return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'UPDATE_COMPLETE', EnableTerminationProtection: true, Outputs: [
      { OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
      { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-infra' }, { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-apps' },
    ] }] }; },
    async createChangeSet(input) { changes.push(input); }, async executeChangeSet() {}, async waitFor() {},
  }, 'OrgForgeBootstrapStack', 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  expect(JSON.parse(changes[0].TemplateBody as string).Metadata.OrgForgeInventory).toEqual(deployed.Metadata!.OrgForgeInventory);
});
