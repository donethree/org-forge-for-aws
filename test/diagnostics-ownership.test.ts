import { expect, test } from 'vitest';
import { generatedFromInventory, parseLiveContext } from '../lib/config/live-context.js';
import { permissionSetArnsFromOwner, permissionSetOutputKey } from '../lib/access/permission-set-outputs.js';
import { managementOwnedSets, prepareDiagnosticsOwnership, preserveDisabledDiagnostics } from '../lib/access/diagnostics-ownership.js';
import { nativeContext } from './fixtures/native-context.js';
import { ownerFixture, pipelineFixture, instanceArn, adminArn, diagnosticsArn } from './fixtures/diagnostics.js';

const options = { required: ['OrganizationAdmin'], optional: ['OrgForgeDiagnostics'] };

test('old ownership accepts absent diagnostics but new ownership strictly projects both sets', () => {
  expect(permissionSetArnsFromOwner(ownerFixture(false), options)).toEqual({ OrganizationAdmin: adminArn });
  expect(permissionSetArnsFromOwner(ownerFixture(), options)).toEqual({ OrganizationAdmin: adminArn, OrgForgeDiagnostics: diagnosticsArn });
});

test.each(['missing', 'orphan', 'duplicate', 'malformed', 'instance', 'binding', 'same-arn'])('diagnostics native output fails closed for %s', (failure) => {
  const owner = ownerFixture(); const key = permissionSetOutputKey('OrgForgeDiagnostics');
  if (failure === 'missing') delete owner.outputs[key];
  if (failure === 'orphan') delete owner.template.Resources.OrgForgeDiagnostics;
  if (failure === 'duplicate') owner.template.Resources.Duplicate = structuredClone(owner.template.Resources.OrgForgeDiagnostics);
  if (failure === 'malformed') owner.outputs[key] = 'not-an-arn';
  if (failure === 'instance') owner.outputs[key] = diagnosticsArn.replace('ssoins-1234567890123456', 'ssoins-0000000000000000');
  if (failure === 'binding') owner.template.Outputs![key] = { Value: diagnosticsArn };
  if (failure === 'same-arn') owner.outputs[key] = adminArn;
  expect(() => permissionSetArnsFromOwner(owner, options)).toThrow(/diagnostics|permission.set|output/i);
});

test('owned diagnostics from a different SSO instance cannot enter the discovered context', () => {
  const f = nativeContext(true); const owner = ownerFixture();
  owner.template.Resources.OrgForgeDiagnostics.Properties!.InstanceArn = 'arn:aws:sso:::instance/ssoins-0000000000000000';
  owner.outputs[permissionSetOutputKey('OrgForgeDiagnostics')] = diagnosticsArn.replace('ssoins-1234567890123456', 'ssoins-0000000000000000');
  f.context.inventory.stacks.OrgForgeAccessOwnershipStack = owner;
  expect(() => generatedFromInventory({ ...f, inventory: f.context.inventory, identityCenter: f.context.generated.identityCenter })).toThrow(/instance/i);
});

test('serialized native context preserves both owned ARNs and ignores a forged diagnostics hint', () => {
  const f = nativeContext(true);
  f.context.inventory.stacks.OrgForgeAccessOwnershipStack = ownerFixture();
  const generated = generatedFromInventory({ ...f, inventory: f.context.inventory, identityCenter: f.context.generated.identityCenter });
  expect(generated.identityCenter.permissionSetArns).toEqual({ OrganizationAdmin: adminArn, OrgForgeDiagnostics: diagnosticsArn });
  expect(parseLiveContext(JSON.parse(JSON.stringify({ ...f.context, generated }))).generated.identityCenter.permissionSetArns).toEqual(generated.identityCenter.permissionSetArns);
  delete f.context.inventory.stacks.OrgForgeAccessOwnershipStack;
  const hint = { ...f.context.generated.identityCenter, permissionSetArns: { OrganizationAdmin: adminArn, OrgForgeDiagnostics: diagnosticsArn } };
  expect(generatedFromInventory({ ...f, inventory: f.context.inventory, identityCenter: hint }).identityCenter.permissionSetArns?.OrgForgeDiagnostics).toBeUndefined();
});

test('requested diagnostics needs proven pipeline logs and creates one management-owned custom PT1H definition', async () => {
  const f = nativeContext(true); f.config.identity.permissions.diagnostics = { enabled: true };
  const definition = await prepareDiagnosticsOwnership({ ...f, identityCenter: f.context.generated.identityCenter,
    readPipeline: async () => pipelineFixture() });
  expect(definition).toMatchObject({ sessionHours: 1, policies: [], inlinePolicy: { Version: '2012-10-17' } });
  expect(Object.keys(managementOwnedSets(f.config, definition))).toEqual(['OrganizationAdmin', 'OrgForgeDiagnostics']);
  await expect(prepareDiagnosticsOwnership({ ...f, identityCenter: f.context.generated.identityCenter,
    readPipeline: async () => null })).rejects.toThrow(/pipeline|ownership/i);
});

test('disabled retained diagnostics freezes native properties and outputs without log discovery', async () => {
  const f = nativeContext(true); const owner = ownerFixture();
  owner.template.Resources.OrgForgeDiagnostics.Properties!.Description = 'retained';
  owner.template.Resources.OrgForgeDiagnostics.DeletionPolicy = 'Retain';
  f.context.inventory.stacks.OrgForgeAccessOwnershipStack = owner;
  expect(await prepareDiagnosticsOwnership({ ...f, identityCenter: f.context.generated.identityCenter,
    readPipeline: async () => { throw new Error('must not discover logs on disable'); } })).toBeUndefined();
  const legacy = { Resources: { Legacy: { Type: 'AWS::SSO::PermissionSet' } }, Outputs: { Legacy: { Value: 'unchanged' } } };
  const retained = preserveDisabledDiagnostics(legacy, owner);
  expect(retained.Resources.OrgForgeDiagnostics).toEqual(owner.template.Resources.OrgForgeDiagnostics);
  expect(retained.Outputs![permissionSetOutputKey('OrgForgeDiagnostics')]).toEqual(owner.template.Outputs![permissionSetOutputKey('OrgForgeDiagnostics')]);
  expect(retained.Resources.Legacy).toEqual(legacy.Resources.Legacy);
  expect(legacy.Resources).not.toHaveProperty('OrgForgeDiagnostics');
  expect(preserveDisabledDiagnostics(legacy, ownerFixture(false))).toEqual(legacy);
});

test('foreign owner cannot supply retained identities or diagnostics outputs', () => {
  const f = nativeContext(true); const owner = ownerFixture(); owner.tags = {};
  f.context.inventory.stacks.OrgForgeAccessOwnershipStack = owner;
  expect(() => generatedFromInventory({ ...f, inventory: f.context.inventory, identityCenter: { instanceArn, identityStoreId: 'd-1234567890' } })).toThrow(/ownership/i);
});
