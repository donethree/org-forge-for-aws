import { expect, test } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeContext } from './fixtures/native-context.js';
import { namedCredentials, readLocalInventory, verifyCaller } from '../bin/support/native-discovery.js';
import { inspectPipeline } from '../bin/support/pipeline-inspection.js';
import { parsePipelineArgs } from '../bin/support/arguments.js';
import { selectHelperAccounts } from '../bin/support/organization-model.js';

const diagnostics = 'arn:aws:sts::111111111111:assumed-role/AWSReservedSSO_OrgForgeDiagnostics_1234567890abcdef/diagnostic-user';
function clients() {
  const f = nativeContext(true);
  return { ...f, deps: {
    async caller() { return { Account: '111111111111', Arn: diagnostics }; },
    async organization() { return { Id: 'o-example', MasterAccountId: '111111111111' }; },
    async accountState() { return 'ACTIVE'; },
    async readStack(name: string) { return f.context.inventory.stacks[name] ?? null; },
    async listOwnedStackNames() { return Object.keys(f.context.inventory.stacks); },
  } };
}
test('caller validation anchors the account and complete role, not substrings', async () => {
  await verifyCaller({ async send() { return { Account: '111111111111', Arn: diagnostics }; } } as never, { accountId: '111111111111', role: 'sso:OrgForgeDiagnostics' });
  for (const Arn of [diagnostics.replace('OrgForgeDiagnostics_', 'OtherOrgForgeDiagnostics_'), diagnostics.replace('111111111111', '999999999999'), 'arn:aws:iam::111111111111:root']) {
    await expect(verifyCaller({ async send() { return { Account: '111111111111', Arn }; } } as never, { accountId: '111111111111', role: 'sso:OrgForgeDiagnostics' })).rejects.toThrow(/caller|role|account/i);
  }
});
test('native discovery uses actual account outputs and never generated IDs', async () => {
  const f = clients(); const inventory = await readLocalInventory(f.config, f.deps, 'setup');
  expect(inventory.accounts['foundation/source'].accountId).toBe('333333333333');
  f.context.inventory.stacks.OrgForgeBootstrapStack.outputs.SourceAccountId = '999999999999';
  await expect(readLocalInventory(f.config, f.deps, 'inspect')).rejects.toThrow(/physical|output/i);
});
test('inspection keeps proven installed identities usable during updates while setup stops', async () => {
  const f = clients(); f.context.inventory.stacks.OrgForgeBootstrapStack.status = 'UPDATE_ROLLBACK_FAILED';
  expect((await readLocalInventory(f.config, f.deps, 'inspect')).accounts['foundation/source'].accountId).toBe('333333333333');
  await expect(readLocalInventory(f.config, f.deps, 'setup')).rejects.toThrow(/UPDATE_ROLLBACK_FAILED/);
  f.context.inventory.stacks.OrgForgeBootstrapStack.tags['org-forge:installation'] = 'foreign';
  await expect(readLocalInventory(f.config, f.deps, 'inspect')).rejects.toThrow(/ownership|installation/i);
});
test('wrong management caller, mismatched region and inactive accounts stop discovery', async () => {
  const f = clients(); f.deps.caller = async () => ({ Account: '999999999999', Arn: diagnostics });
  await expect(readLocalInventory(f.config, f.deps, 'inspect')).rejects.toThrow(/management|caller/i);
  const other = clients(); other.context.inventory.stacks.OrgForgeBootstrapStack.stackId = other.context.inventory.stacks.OrgForgeBootstrapStack.stackId.replace('us-west-2', 'eu-west-1');
  await expect(readLocalInventory(other.config, other.deps, 'inspect')).rejects.toThrow(/region|account/i);
  const inactive = clients(); inactive.deps.accountState = async () => 'CLOSED';
  await expect(readLocalInventory(inactive.config, inactive.deps, 'setup')).rejects.toThrow(/ACTIVE|state/i);
});
test('named provider rejects unsafe auth/credentials sources before any credential retrieval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-provider-test-')); const configFile = join(dir, 'config'); const credentialsFile = join(dir, 'credentials');
  try {
    writeFileSync(credentialsFile, '');
    writeFileSync(configFile, '[profile management-debug]\ncredential_process = must-not-execute\n');
    expect(() => namedCredentials('management-debug', { configFile, credentialsFile })).toThrow(/SSO|auth|credential/i);
    writeFileSync(configFile, '[profile management-debug]\nsso_session = debug\nsso_account_id = 111111111111\nsso_role_name = OrgForgeDiagnostics\nregion = us-west-2\n[sso-session debug]\nsso_start_url = https://example.awsapps.com/start\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n');
    expect(typeof namedCredentials('management-debug', { configFile, credentialsFile })).toBe('function');
    writeFileSync(credentialsFile, '[management-debug]\naws_access_key_id = do-not-read\n');
    expect(() => namedCredentials('management-debug', { configFile, credentialsFile })).toThrow(/credential/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a historical disabled account absent from Organizations does not break current diagnostics', async () => {
  const f = clients(); f.config.projects[0].environments.beta!.enabled = false;
  f.deps.accountState = async (id?: string) => {
    if (id === '666666666666') throw Object.assign(new Error('account not found'), { name: 'AccountNotFoundException' });
    return 'ACTIVE';
  };
  const inventory = await readLocalInventory(f.config, f.deps, 'inspect');
  expect(inventory.accountStates?.['666666666666']).toBe('NOT_IN_ORGANIZATION');
  expect(inventory.accounts['project/payments/beta'].accountId).toBe('666666666666');
  f.config.projects[0].environments.beta!.enabled = true;
  await expect(readLocalInventory(f.config, f.deps, 'setup')).rejects.toThrow(/state|ACTIVE/i);
});

test.each(['aws_access_key_id = STATIC_FIXTURE\n  aws_secret_access_key = FIXTURE_NOT_A_SECRET', 'credential_process = must-not-execute'])('indented competing SDK auth keys are rejected before a provider can execute: %s', (auth) => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-auth-parity-')); const configFile = join(dir, 'config'); const credentialsFile = join(dir, 'credentials');
  try {
    writeFileSync(credentialsFile, '');
    writeFileSync(configFile, `[profile management-debug]\nsso_session = fixture-debug\nsso_account_id = 111111111111\nsso_role_name = OrgForgeDiagnostics\nregion = us-west-2\n  ${auth}\n[sso-session fixture-debug]\nsso_start_url = https://example.awsapps.com/start\nsso_region = us-east-1\nsso_registration_scopes = sso:account:access\n`);
    expect(() => namedCredentials('management-debug', { configFile, credentialsFile })).toThrow(/credential|auth/i);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a pending project stack cannot block inspection of proven installed foundation identities', async () => {
  const f = clients(); const inventory = f.context.inventory;
  f.config.projects.push({ key: 'ledger', templateVersion: '1.0', repository: false, delivery: { enabled: false, branch: 'main' }, scps: [],
    environments: { beta: { enabled: true, accountName: 'ledger-beta', email: 'ledger@example.com' } } });
  const template = { Resources: { LedgerAccount: { Type: 'AWS::Organizations::Account', Properties: { AccountName: 'ledger-beta', Email: 'ledger@example.com' } } } };
  inventory.manifest.stacks.OrgForgeProjectLedgerStack = { state: 'pending', accountKeys: ['project/ledger/beta'], template };
  inventory.manifest.accounts['project/ledger/beta'] = { key: 'project/ledger/beta', kind: 'project', projectKey: 'ledger', envKey: 'beta',
    stackName: 'OrgForgeProjectLedgerStack', logicalId: 'LedgerAccount', outputKey: 'LedgerAccountId', accountName: 'ledger-beta', email: 'ledger@example.com' };
  inventory.stacks.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory = structuredClone(inventory.manifest);
  inventory.stacks.OrgForgeProjectLedgerStack = { stackName: 'OrgForgeProjectLedgerStack', stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeProjectLedgerStack/id',
    status: 'CREATE_IN_PROGRESS', tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' }, physicalIds: {}, outputs: {}, template };
  const result = await readLocalInventory(f.config, f.deps, 'inspect');
  expect(result.accounts['foundation/source'].accountId).toBe('333333333333');
  expect(result.accounts['project/ledger/beta'].accountId).toBeUndefined();
});

test('an unrelated suspended project is reported but cannot block organization pipeline inspection or authorize that project', async () => {
  const f = clients(); f.config.identity.permissions.diagnostics.enabled = true;
  f.config.projects[0].pipelineDiagnostics = { pipelines: [{ name: 'PaymentsDelivery', stackName: 'PaymentsPipeline', account: { environment: 'beta' } }] };
  f.deps.accountState = async (id?: string) => id === '666666666666' ? 'SUSPENDED' : 'ACTIVE';
  const inspected: string[] = [];
  const deps = { config: f.config, inventory: () => readLocalInventory(f.config, f.deps, 'inspect'),
    async verify(location: { accountId: string }) { inspected.push(location.accountId); },
    async listExecutions() { return { pipelineExecutionSummaries: [] }; },
    async getExecution() { return undefined; }, async listActions() { return { actionExecutionDetails: [] }; },
  };
  const report = await inspectPipeline(parsePipelineArgs(['status', '--org']), deps);
  expect(report.location.accountId).toBe('222222222222');
  expect(report.notes?.join()).toMatch(/project\/payments\/beta.*SUSPENDED/i);
  await expect(inspectPipeline(parsePipelineArgs(['status', '--project', 'payments', '--pipeline', 'PaymentsDelivery']), deps)).rejects.toThrow(/active|state/i);
  expect(inspected).toEqual(['222222222222']);
  await expect(readLocalInventory(f.config, f.deps, 'setup')).rejects.toThrow(/ACTIVE|state/i);
});

test.each([{ projectKey: 'payments' }, { envKey: 'beta' }, { projectKey: 'payments', envKey: 'beta' }])('foundation native identities reject project classification before routing: %j', async (classification) => {
  const f = clients();
  const root = f.context.inventory.stacks.OrgForgeBootstrapStack.template.Metadata!.OrgForgeInventory as typeof f.context.inventory.manifest;
  Object.assign(root.accounts['foundation/source'], classification);
  await expect(readLocalInventory(f.config, f.deps, 'inspect')).rejects.toThrow(/classification|identity/i);
});

test('account selection independently rejects declaration/native classification disagreement', () => {
  const f = clients(); f.context.inventory.accounts['foundation/source'].projectKey = 'payments';
  f.context.inventory.accounts['foundation/source'].envKey = 'beta';
  expect(() => selectHelperAccounts(f.config, f.context.inventory)).toThrow(/classification|identity/i);
});
