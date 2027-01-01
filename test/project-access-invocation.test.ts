import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runProjectAccessFromHandoff } from '../lib/project-access/invocation.js';
import { prepareProjectAccessHandoff } from '../lib/project-access/reconcile-handoff.js';
import { parsePipelineBinding } from '../lib/infrastructure/pipeline-binding.js';
import type { ProjectAccessBindingParameter } from '../lib/project-access/runtime-binding.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { nativeContext } from './fixtures/native-context.js';
import { pipelineBinding } from './fixtures/pipeline.js';
import { projectStackName } from '../lib/config/names.js';
import { generatedFromInventory } from '../lib/config/live-context.js';
import type { LiveContext } from '../lib/config/live-context.js';

const { config, context } = nativeContext(true);
const currentName = projectStackName('payments');
const historicalName = 'OrgForgeProjectPaymentsStack';
const inventory = context.inventory;
const paymentAccount = { ...inventory.accounts['project/payments/beta'], stackName: currentName };
const historicalStack = inventory.stacks[historicalName];
config.projects[0].templateVersion = '1.0';
inventory.manifest.stacks[currentName] = { ...inventory.manifest.stacks[historicalName], templateVersion: '1.0' };
inventory.manifest.accounts[paymentAccount.key] = inventory.accounts[paymentAccount.key] = paymentAccount;
inventory.stacks[currentName] = { ...historicalStack, stackId: historicalStack.stackId.replace(historicalName, currentName), stackName: currentName };
delete inventory.manifest.stacks[historicalName];
delete inventory.stacks[historicalName];
context.generated = generatedFromInventory({ config, inventory, identityCenter: context.generated.identityCenter });
const revision = 'f'.repeat(40);
const pin = { instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456', identityStoreId: 'd-1234567890' };
const expectedPin = { version: 1, installationId: 'org-forge:111111111111:o-example', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', ...pin };
const input = { config, revision, pipelineBinding,
  functionVersionArn: 'arn:aws:lambda:us-west-2:222222222222:function:OrgForgeProjectAccess:18' };
const success = { StatusCode: 200, ExecutedVersion: '18', Payload: Buffer.from(JSON.stringify({ revision, checkedProjects: 1, createdGroups: 2, createdSets: 2, createdAssignments: 2 })) };
const saved = { name: '/org-forge/project-access/v1/binding', version: 1, type: 'String', value: JSON.stringify(expectedPin) };

function depsForRun() {
  return { parameter: { read: vi.fn<ProjectAccessBindingParameter['read']>().mockResolvedValue(saved),
    create: vi.fn<ProjectAccessBindingParameter['create']>().mockResolvedValue(undefined) },
  invoke: vi.fn<Parameters<typeof runProjectAccessFromHandoff>[1]['invoke']>().mockResolvedValue(success), write: vi.fn<(record: string) => void>() };
}

function expectNoEffects(deps: ReturnType<typeof depsForRun>) {
  expect(deps.parameter.read).not.toHaveBeenCalled();
  expect(deps.parameter.create).not.toHaveBeenCalled();
  expect(deps.invoke).not.toHaveBeenCalled();
  expect(deps.write).not.toHaveBeenCalled();
}

const dirs: string[] = [];
afterEach(() => { for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function buildHandoff() {
  const directory = mkdtempSync(join(tmpdir(), 'org-forge-access-handoff-'));
  dirs.push(directory);
  const handoffPath = join(directory, 'verified.json');
  return { directory, handoffPath, env: { ORG_FORGE_ACCESS_HANDOFF: handoffPath, ORG_FORGE_ACCESS_REVISION: revision } };
}

test('an installed pipeline with no inline pin creates and reads back the pin before invoking the exact qualified revision', async () => {
  const { handoffPath, env } = buildHandoff();
  const publish = prepareProjectAccessHandoff(env)!;
  await publish(context);
  expect(statSync(handoffPath).mode & 0o777).toBe(0o600);
  const deps = depsForRun();
  deps.parameter.read.mockResolvedValueOnce(undefined);
  await runProjectAccessFromHandoff({ ...input, handoffPath }, deps);
  expect(deps.parameter.create).toHaveBeenCalledOnce();
  expect(JSON.parse(deps.parameter.create.mock.calls[0][0])).toEqual(expectedPin);
  expect(deps.parameter.read).toHaveBeenCalledTimes(2);
  expect(deps.invoke).toHaveBeenCalledOnce();
  expect(deps.parameter.read.mock.invocationCallOrder[1]).toBeLessThan(deps.invoke.mock.invocationCallOrder[0]);
  const request = deps.invoke.mock.calls[0][0];
  expect(request).toMatchObject({ FunctionName: input.functionVersionArn, InvocationType: 'RequestResponse' });
  expect(JSON.parse(Buffer.from(request.Payload).toString())).toEqual({ version: 1, revision, ...pin,
    installationId: expectedPin.installationId, homeRegion: 'us-west-2', excludedAccountIds: ['111111111111', '222222222222'],
    projects: [{ key: 'payments', alias: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }] });
  expect(deps.write).toHaveBeenCalledOnce();
  expect(deps.invoke.mock.invocationCallOrder[0]).toBeLessThan(deps.write.mock.invocationCallOrder[0]);
});

test.each(['missing', 'stale revision', 'altered context', 'extra field', 'public mode', 'symlink'])('a %s handoff never invokes or publishes', async (fault) => {
  const { directory, handoffPath } = buildHandoff();
  if (fault !== 'missing') {
    const artifact = { version: 1, revision: fault === 'stale revision' ? 'e'.repeat(40) : revision, context: structuredClone(context) };
    if (fault === 'altered context') artifact.context.generated.accountIds.projects!.payments.beta = '999999999999';
    const path = fault === 'symlink' ? join(directory, 'other.json') : handoffPath;
    writeFileSync(path, JSON.stringify(fault === 'extra field' ? { ...artifact, unexpected: true } : artifact), { mode: 0o600 });
    if (fault === 'public mode') chmodSync(path, 0o644);
    if (fault === 'symlink') symlinkSync(path, handoffPath);
  }
  const deps = depsForRun();
  await expect(runProjectAccessFromHandoff({ ...input, handoffPath }, deps)).rejects.toThrow(/handoff/i);
  expectNoEffects(deps);
});

test('handoff preparation rejects partial settings, a shared directory, and reuse of an existing pathname', async () => {
  const { directory, handoffPath, env } = buildHandoff();
  expect(prepareProjectAccessHandoff({})).toBeUndefined();
  expect(() => prepareProjectAccessHandoff({ ORG_FORGE_ACCESS_REVISION: revision })).toThrow(/handoff/i);
  expect(() => prepareProjectAccessHandoff({ ORG_FORGE_ACCESS_HANDOFF: handoffPath })).toThrow(/revision/i);
  chmodSync(directory, 0o755);
  expect(() => prepareProjectAccessHandoff(env)).toThrow(/private directory/i);
  chmodSync(directory, 0o700);
  const publish = prepareProjectAccessHandoff(env)!;
  await publish(context);
  await expect(publish(context)).rejects.toThrow(/handoff/i);
  expect(() => prepareProjectAccessHandoff(env)).toThrow(/already exists/i);
});

test('a missing exact environment binding late in the batch prevents pin creation, invocation and export', async () => {
  const { handoffPath, env } = buildHandoff();
  const batch = validateOrganizationConfig({ ...config,
    projects: [{ key: 'manuals', templateVersion: '1.0', environments: {}, scps: [] }, ...config.projects] });
  const batchContext: LiveContext = structuredClone(context);
  const manuals = projectStackName('manuals');
  batchContext.inventory.manifest.stacks[manuals] = { state: 'owned', templateVersion: '1.0', accountKeys: [] };
  batchContext.inventory.stacks[manuals] = { ...historicalStack, stackName: manuals, stackId: historicalStack.stackId.replace(historicalName, manuals),
    template: { Resources: { ProjectOU: { Type: 'AWS::Organizations::OrganizationalUnit' } } }, outputs: {}, physicalIds: { ProjectOU: 'ou-manuals' } };
  batchContext.inventory.accountStates!['666666666666'] = 'SUSPENDED';
  batchContext.active = batchContext.active.filter(({ projectKey }) => projectKey !== 'payments');
  const previous = { ...batch, projects: batch.projects.map((p) => p.key === 'payments' ? { ...p, environments: {} } : p) };
  batchContext.generated = generatedFromInventory({ config: previous, inventory: batchContext.inventory, identityCenter: context.generated.identityCenter });
  await prepareProjectAccessHandoff(env)!(batchContext);
  const deps = depsForRun();
  await expect(runProjectAccessFromHandoff({ ...input, config: batch, handoffPath }, deps)).rejects.toThrow(/missing verified account binding for payments\/beta/);
  expectNoEffects(deps);
});

test.each([true, false])('a grant-bearing project with no account binding rejects the whole handoff (owned OU: %s)', async (owned) => {
  const { handoffPath, env } = buildHandoff();
  const configWithLedger = validateOrganizationConfig({ ...config, projects: [...config.projects, {
    key: 'ledger', templateVersion: '1.0', scps: [], environments: { beta: { enabled: true, accountName: 'ledger-beta', email: 'ledger@example.com' } },
  }] });
  const batchContext = structuredClone(context);
  if (owned) {
    const name = projectStackName('ledger');
    batchContext.inventory.manifest.stacks[name] = { state: 'owned', templateVersion: '1.0', accountKeys: [] };
    batchContext.inventory.stacks[name] = { ...historicalStack, stackName: name, stackId: historicalStack.stackId.replace(historicalName, name),
      template: { Resources: { ProjectOU: { Type: 'AWS::Organizations::OrganizationalUnit' } } }, outputs: {}, physicalIds: { ProjectOU: 'ou-ledger' } };
  }
  batchContext.generated = generatedFromInventory({ config: configWithLedger, inventory: batchContext.inventory, identityCenter: context.generated.identityCenter });
  await prepareProjectAccessHandoff(env)!(batchContext);
  const deps = depsForRun();
  await expect(runProjectAccessFromHandoff({ ...input, config: configWithLedger, handoffPath }, deps)).rejects.toThrow(/missing verified account binding for ledger\/beta/);
  expectNoEffects(deps);
});

test.each(['$LATEST', 'approved-alias', '18:extra'])('a handoff does not authorize a non-version qualifier: %s', async (qualifier) => {
  const { handoffPath, env } = buildHandoff();
  await prepareProjectAccessHandoff(env)!(context);
  const deps = depsForRun();
  const functionVersionArn = `arn:aws:lambda:us-west-2:222222222222:function:OrgForgeProjectAccess:${qualifier}`;
  await expect(runProjectAccessFromHandoff({ ...input, handoffPath, functionVersionArn }, deps)).rejects.toThrow(/qualified version/);
  expectNoEffects(deps);
});

test('an exact existing pin needs no write and successful invocation exports only the eligible project coordinates', async () => {
  const { handoffPath, env } = buildHandoff();
  await prepareProjectAccessHandoff(env)!(context);
  const batch = validateOrganizationConfig({ ...config,
    projects: [...config.projects, { key: 'historical', templateVersion: '1.0', environments: {}, scps: [] }] });
  const deps = depsForRun();
  await runProjectAccessFromHandoff({ ...input, config: batch, handoffPath }, deps);
  expect(deps.parameter.create).not.toHaveBeenCalled();
  expect(deps.write.mock.calls.map(([line]) => JSON.parse(line.replace(/^ORG_FORGE_PROJECT_PROFILE_BINDING /, '')))).toEqual([{
    version: 1, revision, key: 'payments', alias: 'payments', ssoRegion: 'us-west-2',
    environments: [{ key: 'beta', accountId: '666666666666', region: 'eu-west-1' }],
  }]);
});

test.each([{ FunctionError: 'Unhandled' }, { ExecutedVersion: '17' }, { Payload: Buffer.from('{}') }])('a failed Lambda response cannot emit any bindings: %j', async (response) => {
  const { handoffPath, env } = buildHandoff();
  await prepareProjectAccessHandoff(env)!(context);
  const deps = depsForRun();
  deps.invoke.mockResolvedValueOnce({ ...success, ...response });
  await expect(runProjectAccessFromHandoff({ ...input, handoffPath }, deps)).rejects.toThrow(/Lambda/);
  expect(deps.invoke).toHaveBeenCalledOnce();
  expect(deps.write).not.toHaveBeenCalled();
});

test('disabled Identity Center does not need a handoff and touches neither the pin nor writer', async () => {
  const { handoffPath } = buildHandoff();
  const deps = depsForRun();
  await runProjectAccessFromHandoff({ ...input, handoffPath, config: { ...config, identity: { ...config.identity, enabled: false } } }, deps);
  expectNoEffects(deps);
});

test.each([
  {},
  { beta: { ...config.projects[0].environments.beta!, enabled: false } },
])('no grant-bearing work does not initialize a pin or invoke the writer: %j', async (environments) => {
  const { handoffPath, env } = buildHandoff();
  const noWork = validateOrganizationConfig({ ...config, projects: [{ ...config.projects[0], environments }] });
  const { inventory } = context;
  const active = context.active.filter(({ projectKey }) => projectKey !== 'payments');
  await prepareProjectAccessHandoff(env)!({ ...context, active, generated: generatedFromInventory({ config: noWork, inventory, identityCenter: context.generated.identityCenter }) });
  const deps = depsForRun();
  await runProjectAccessFromHandoff({ ...input, config: noWork, handoffPath }, deps);
  expectNoEffects(deps);
});

test('installed pipeline metadata does not accept an inline project access pin', () => {
  expect(parsePipelineBinding(JSON.stringify(pipelineBinding))).toEqual(pipelineBinding);
  expect(() => parsePipelineBinding({ ...pipelineBinding, projectAccessBinding: pin })).toThrow(/binding/i);
});

test.each([{ instanceArn: 'arn:aws:sso:::instance/ssoins-oooooooooooooooo' }, { identityStoreId: 'd-9999999999' },
  { sourceAccountId: '999999999999' }])('valid-shaped but foreign protected pin refuses to invoke: %j', async (foreignPin) => {
  const { handoffPath, env } = buildHandoff();
  await prepareProjectAccessHandoff(env)!(context);
  const deps = depsForRun();
  deps.parameter.read.mockResolvedValueOnce({ ...saved, value: JSON.stringify({ ...expectedPin, ...foreignPin }) });
  await expect(runProjectAccessFromHandoff({ ...input, handoffPath }, deps)).rejects.toThrow(/stored project access binding/i);
  expect(deps.parameter.create).not.toHaveBeenCalled();
  expect(deps.invoke).not.toHaveBeenCalled();
  expect(deps.write).not.toHaveBeenCalled();
});
