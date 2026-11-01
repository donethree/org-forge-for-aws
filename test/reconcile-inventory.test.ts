import { expect, test } from 'vitest';
import example from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { reconcileTopology, assertImmutableIdentities } from '../lib/inventory/reconcile.js';
import { parseInventoryManifest, type InventorySnapshot } from '../lib/inventory/types.js';
import { inventorySnapshots } from './fixtures/inventory.js';
import { App } from 'aws-cdk-lib';
import { defaultSynthStacks } from '../lib/pipeline/phase2.js';

function setup() {
  const { manifest, snapshots } = inventorySnapshots();
  const config = validateOrganizationConfig({ ...example, foundation: { ...example.foundation,
    dns: { ...example.foundation.dns, enabled: false } },
    projects: [{ key: 'payments', repository: 'payments',
      environments: { beta: { enabled: true, accountName: 'payments-beta', email: 'AWS+payments-beta@Example.com' } } }] });
  const inventory: InventorySnapshot = { manifest: parseInventoryManifest(manifest), stacks: snapshots,
    accounts: parseInventoryManifest(manifest).accounts,
    accountStates: { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE', '666666666666': 'ACTIVE' } };
  const project = snapshots.OrgForgeProjectPaymentsStack.template;
  project.Resources.ProjectOU = { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Payments', ParentId: 'ou-apps' }, DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain' };
  project.Resources.BetaAccountC789.Properties!.ParentIds = [{ Ref: 'ProjectOU' }];
  project.Resources.BetaAccountC789.DeletionPolicy = 'Retain';
  project.Outputs = { BetaAccountId: { Value: { 'Fn::GetAtt': ['BetaAccountC789', 'AccountId'] } } };
  return { config, inventory, project };
}

test('removing a project preserves its native account ownership without activating its workloads', () => {
  const { manifest, snapshots } = inventorySnapshots();
  const config = validateOrganizationConfig({ ...example, projects: [],
    foundation: { ...example.foundation, dns: { ...example.foundation.dns, enabled: false } } });
  const inventory: InventorySnapshot = {
    manifest: parseInventoryManifest(manifest), stacks: snapshots,
    accounts: parseInventoryManifest(manifest).accounts,
    accountStates: { '222222222222': 'ACTIVE', '333333333333': 'ACTIVE' },
  };
  const result = reconcileTopology({ config, inventory, freshTemplates: {} });
  expect(result.templates.OrgForgeProjectPaymentsStack.Resources.BetaAccountC789)
    .toEqual(snapshots.OrgForgeProjectPaymentsStack.template.Resources.BetaAccountC789);
  expect(result.identities.find((account) => account.key === 'project/payments/beta')?.accountId)
    .toBe('666666666666');
  expect(result.active.some((account) => account.key === 'project/payments/beta')).toBe(false);
});

test('disable removal and reenable preserve native account and OU identity across disposable inputs', () => {
  const { config, inventory, project } = setup();
  config.projects[0].environments.beta!.enabled = false;
  const disabled = reconcileTopology({ config, inventory, freshTemplates: {} });
  expect(disabled.templates.OrgForgeProjectPaymentsStack.Resources.ProjectOU).toEqual(project.Resources.ProjectOU);
  expect(disabled.templates.OrgForgeProjectPaymentsStack.Outputs).toEqual(project.Outputs);
  expect(disabled.active.map((a) => a.key)).not.toContain('project/payments/beta');
  config.projects[0].environments.beta!.enabled = true;
  const reenabled = reconcileTopology({ config: JSON.parse(JSON.stringify(config)), inventory, freshTemplates: {} });
  expect(reenabled.active.find((a) => a.key === 'project/payments/beta')).toEqual({
    key: 'project/payments/beta', accountId: '666666666666', projectKey: 'payments', envKey: 'beta', regions: ['us-west-2'],
  });
  expect(reenabled.templates.OrgForgeProjectPaymentsStack.Resources.BetaAccountC789).toEqual(project.Resources.BetaAccountC789);
});

test.each(['accountName', 'email'] as const)('refuses immutable %s edits even when account is disabled', (field) => {
  const { config, inventory } = setup();
  config.projects[0].environments.beta!.enabled = false;
  config.projects[0].environments.beta![field] = field === 'email' ? 'other@example.com' : 'renamed';
  expect(() => assertImmutableIdentities(config, inventory)).toThrow(/immutable|identity/i);
});

test('refuses an old email under a new project identity', () => {
  const { config, inventory } = setup();
  config.projects[0].key = 'replacement';
  expect(() => assertImmutableIdentities(config, inventory)).toThrow(/email|identity/i);
});

test.each(['CLOSED', 'PENDING_CLOSURE', 'SUSPENDED', undefined])('does not reactivate an account with live state %s', (state) => {
  const { config, inventory } = setup();
  if (state) inventory.accountStates!['666666666666'] = state;
  else delete inventory.accountStates!['666666666666'];
  expect(() => reconcileTopology({ config, inventory, freshTemplates: {} })).toThrow(/state|active/i);
});

test('preserves serialized dependency closure when both project accounts are removed', () => {
  const { config, inventory, project } = setup();
  const identity = { ...inventory.accounts['project/payments/beta'], key: 'project/payments/prod', envKey: 'prod',
    logicalId: 'ProdAccount', outputKey: 'ProdAccountId', accountName: 'payments-prod', email: 'aws+payments-prod@example.com', accountId: '777777777777' };
  inventory.accounts[identity.key] = identity;
  inventory.manifest.accounts[identity.key] = identity;
  inventory.manifest.stacks.OrgForgeProjectPaymentsStack.accountKeys.push(identity.key);
  project.Resources.ProdAccount = { Type: 'AWS::Organizations::Account', DeletionPolicy: 'Retain', DependsOn: ['BetaAccountC789'],
    Properties: { AccountName: identity.accountName, Email: identity.email, ParentIds: [{ Ref: 'ProjectOU' }] } };
  project.Outputs!.ProdAccountId = { Value: { 'Fn::GetAtt': ['ProdAccount', 'AccountId'] } };
  delete project.Resources.ProjectOU.DeletionPolicy; // pre-fix native defaults must not survive a new reconciliation
  config.projects = [];
  const result = reconcileTopology({ config, inventory, freshTemplates: {} });
  expect(result.templates.OrgForgeProjectPaymentsStack.Resources.ProdAccount.DependsOn).toEqual(['BetaAccountC789']);
  expect(Object.keys(result.templates.OrgForgeProjectPaymentsStack.Resources).sort()).toEqual(['BetaAccountC789', 'ProdAccount', 'ProjectOU']);
  for (const resource of Object.values(result.templates.OrgForgeProjectPaymentsStack.Resources)) {
    expect(resource.DeletionPolicy).toBe('Retain');
    expect(resource.UpdateReplacePolicy).toBe('Retain');
  }
  expect(project.Resources.ProjectOU.DeletionPolicy).toBeUndefined(); // native input is immutable
});

test('never-enabled accounts create nothing and empty templates are not submitted', () => {
  const { config, inventory } = setup();
  config.projects.push({ key: 'new', repository: false, delivery: { enabled: false, branch: 'main' },
    environments: { beta: { accountName: 'new-beta', email: 'aws+new-beta@example.com', enabled: false } } });
  const result = reconcileTopology({ config, inventory, freshTemplates: { OrgForgeFoundationStack: { Resources: {} } } });
  expect(result.templates.OrgForgeFoundationStack).toBeUndefined();
  expect(result.identities.some((a) => a.key === 'project/new/beta')).toBe(false);
});

test('new native account binding is recorded but not activated before physical discovery', () => {
  const { config, inventory } = setup();
  config.projects.push({ key: 'new', repository: false, delivery: { enabled: false, branch: 'main' },
    environments: { beta: { accountName: 'new-beta', email: 'aws+new-beta@example.com', enabled: true } } });
  const result = reconcileTopology({ config, inventory, freshTemplates: { OrgForgeProjectNewStack588af071acab: {
    Resources: { BetaAccount: { Type: 'AWS::Organizations::Account', Properties: { AccountName: 'new-beta', Email: 'aws+new-beta@example.com' }, DeletionPolicy: 'Retain' } },
    Outputs: { BetaAccountId: { Value: { 'Fn::GetAtt': ['BetaAccount', 'AccountId'] } } },
  } } });
  expect(result.identities.find((a) => a.key === 'project/new/beta')?.logicalId).toBe('BetaAccount');
  expect(result.active.some((a) => a.key === 'project/new/beta')).toBe(false);
});

test('keeps original logical bindings when newer synthesis changes construct IDs', () => {
  const { config, inventory, project } = setup();
  const result = reconcileTopology({ config, inventory, freshTemplates: { OrgForgeProjectPaymentsStack: {
    Resources: {
      RenamedOU: structuredClone(project.Resources.ProjectOU),
      RenamedAccount: { ...structuredClone(project.Resources.BetaAccountC789), Properties: {
        ...project.Resources.BetaAccountC789.Properties, ParentIds: [{ Ref: 'RenamedOU' }],
      } },
    }, Outputs: { BetaAccountId: { Value: { 'Fn::GetAtt': ['RenamedAccount', 'AccountId'] } } },
  } } });
  expect(Object.keys(result.templates.OrgForgeProjectPaymentsStack.Resources).sort()).toEqual(['BetaAccountC789', 'ProjectOU']);
  expect(result.templates.OrgForgeProjectPaymentsStack.Resources.BetaAccountC789).toEqual(project.Resources.BetaAccountC789);
});

test('does not submit undeclared accounts or a template exceeding direct API capacity', () => {
  const { config, inventory } = setup();
  expect(() => reconcileTopology({ config, inventory, freshTemplates: { OrgForgeSurpriseStack: {
    Resources: { Surprise: { Type: 'AWS::Organizations::Account', Properties: { AccountName: 'surprise', Email: 'surprise@example.com' } } },
  } } })).toThrow(/undeclared|unregistered/i);
  expect(() => reconcileTopology({ config, inventory, freshTemplates: { OrgForgeProjectPaymentsStack: {
    Resources: {}, Description: 'é'.repeat(26_000),
  } } })).toThrow(/capacity/i);
});

test('disabled historical DNS identity stays protected but is not initialized', () => {
  const { config, inventory } = setup();
  for (const [key, id] of [['dns', '444444444444']]) {
    const identity = { key: `foundation/${key}`, kind: 'foundation' as const, stackName: 'OrgForgeFoundationStack',
      logicalId: `${key}Account`, outputKey: `${key}Id`, accountName: key, email: `aws+${key}@example.com`, accountId: id };
    inventory.accounts[identity.key] = identity;
    inventory.manifest.accounts[identity.key] = identity;
    inventory.stacks.OrgForgeFoundationStack ??= { ...inventory.stacks.OrgForgeProjectPaymentsStack,
      stackName: 'OrgForgeFoundationStack', template: { Resources: {}, Outputs: {} }, outputs: {}, physicalIds: {} };
    inventory.stacks.OrgForgeFoundationStack.template.Resources[identity.logicalId] = {
      Type: 'AWS::Organizations::Account', Properties: { AccountName: key, Email: identity.email }, DeletionPolicy: 'Retain',
    };
    inventory.stacks.OrgForgeFoundationStack.template.Outputs![identity.outputKey] = { Value: { 'Fn::GetAtt': [identity.logicalId, 'AccountId'] } };
  }
  const result = reconcileTopology({ config, inventory, freshTemplates: {} });
  expect(result.identities.filter((a) => a.key === 'foundation/dns').map((a) => a.accountId)).toEqual(['444444444444']);
  expect(result.active.some((a) => a.key === 'foundation/dns')).toBe(false);
});

test('real management synthesis consumes historical ownership instead of dropping disabled accounts', () => {
  const { config, inventory } = setup();
  config.projects[0].environments.beta!.enabled = false;
  const stacks = defaultSynthStacks(new App({ context: { '@aws-cdk/core:versionReporting': false } }), config,
    { infrastructure: 'ou-example-infra', applications: 'ou-example-apps' }, inventory);
  const template = JSON.parse(stacks.find((s) => s.stackName === 'OrgForgeProjectPaymentsStack')!.templateBody);
  expect(template.Resources.BetaAccountC789.Properties.Email).toBe('AWS+payments-beta@Example.com');
  expect(template.Outputs.BetaAccountId.Value).toEqual({ 'Fn::GetAtt': ['BetaAccountC789', 'AccountId'] });
});
