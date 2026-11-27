import { createRequire } from 'node:module';
import { expect, test } from 'vitest';
import { renderImportedRoleTemplate } from '../lib/imports/role-template.js';

const { makeSetupHandler, makeAssignmentScopeTags } = createRequire(import.meta.url)('../lib/imports/setup-handler.cjs');
const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };
const candidateAccountId = '123456789012';
const stackSet = { StackSetName: 'OrgForgeImportedAccountAccess', StackSetId: 'OrgForgeImportedAccountAccess:desired', Status: 'ACTIVE',
  StackSetARN: 'arn:aws:cloudformation:us-west-2:111111111111:stackset/OrgForgeImportedAccountAccess:desired',
  TemplateBody: JSON.stringify(renderImportedRoleTemplate(binding)), PermissionModel: 'SERVICE_MANAGED',
  Parameters: [], Capabilities: ['CAPABILITY_NAMED_IAM'], AutoDeployment: { Enabled: false },
  Tags: [{ Key: 'org-forge:import-installation', Value: binding.installationId }] };

function fixture() {
  const events: string[] = [];
  let status = 'DISABLED';
  let installed: object | undefined;
  const deps = { binding, template: renderImportedRoleTemplate(binding),
    organization: async () => ({ Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' }),
    account: async () => ({ Id: candidateAccountId, State: 'ACTIVE', JoinedMethod: 'INVITED' }),
    access: async () => { events.push('describe access'); return status; },
    activate: async () => { events.push('activate'); status = 'ENABLED'; },
    readSet: async () => { events.push('describe fixed set'); return installed; },
    createSet: async (input: unknown) => {
      events.push('create');
      expect(input).toMatchObject({ StackSetName: 'OrgForgeImportedAccountAccess', CallAs: 'SELF', PermissionModel: 'SERVICE_MANAGED',
        AutoDeployment: { Enabled: false }, Capabilities: ['CAPABILITY_NAMED_IAM'] });
      expect(input).not.toHaveProperty('DeploymentTargets');
      installed = stackSet;
    },
  };
  return { deps, events };
}

test('eligible first import activates once and installs only the fixed definition', async () => {
  const { deps, events } = fixture();
  const handle = makeSetupHandler(deps);
  expect(await handle({ candidateAccountId })).toEqual({ status: 'ready', stackSetId: stackSet.StackSetId });
  expect(events).toEqual(['describe access', 'activate', 'describe access', 'describe fixed set', 'create', 'describe fixed set']);
  expect(await handle({ candidateAccountId })).toEqual({ status: 'ready', stackSetId: stackSet.StackSetId });
  expect(events.slice(6)).toEqual(['describe access', 'describe fixed set']);
});

test('a failed definition write can retry without reactivating', async () => {
  const { deps, events } = fixture();
  await expect(makeSetupHandler({ ...deps, createSet: async () => { throw new Error('timeout'); } })({ candidateAccountId })).rejects.toThrow('timeout');
  await expect(makeSetupHandler(deps)({ candidateAccountId })).resolves.toMatchObject({ status: 'ready' });
  expect(events.filter((e) => e === 'activate')).toHaveLength(1);
});

test('ineligible or extra input never reaches the trusted-access API', async () => {
  const { deps, events } = fixture();
  await expect(makeSetupHandler(deps)({ candidateAccountId, TemplateBody: '{}' })).rejects.toThrow();
  await expect(makeSetupHandler({ ...deps, account: async () => ({ ...await deps.account(), State: 'PENDING_ACTIVATION' }) })({ candidateAccountId })).rejects.toThrow();
  expect(events).toEqual([]);
});

test.each([
  { StackSetName: 'Other' }, { Tags: [] }, { TemplateBody: '{}' }, { Parameters: [{ ParameterKey: 'owner' }] },
  { PermissionModel: 'SELF_MANAGED' }, { AutoDeployment: { Enabled: true } },
])('refuses a foreign or unsafe StackSet (%#)', async (overrides) => {
  const { deps, events } = fixture();
  await expect(makeSetupHandler({ ...deps, access: async () => 'ENABLED', readSet: async () => ({ ...stackSet, ...overrides }) })({ candidateAccountId })).rejects.toThrow();
  expect(events).toEqual([]);
});

test('assignments are scoped by the two proven management permission sets, not by a candidate input', () => {
  const installation = binding.installationId;
  const instance = 'arn:aws:sso:::instance/ssoins-1234567890abcdef';
  const owner = { StackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeAccessOwnershipStack/abc',
    StackName: 'OrgForgeAccessOwnershipStack', StackStatus: 'UPDATE_COMPLETE', Tags: [{ Key: 'org-forge:installation', Value: installation }],
    Outputs: [{ OutputKey: 'Admin', OutputValue: 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-1111111111111111' },
      { OutputKey: 'Debug', OutputValue: 'arn:aws:sso:::permissionSet/ssoins-1234567890abcdef/ps-2222222222222222' }], };
  const template = { Resources: {
    AdminSet: { Type: 'AWS::SSO::PermissionSet', Properties: { Name: 'OrganizationAdmin', InstanceArn: instance } },
    DebugSet: { Type: 'AWS::SSO::PermissionSet', Properties: { Name: 'OrgForgeDiagnostics', InstanceArn: instance } },
  }, Outputs: { Admin: { Value: { 'Fn::GetAtt': ['AdminSet', 'PermissionSetArn'] } }, Debug: { Value: { 'Fn::GetAtt': ['DebugSet', 'PermissionSetArn'] } } } };
  expect(makeAssignmentScopeTags(binding, owner, template, instance)).toEqual([
    { Key: 'org-forge:import-sso-instance', Value: 'ssoins-1234567890abcdef' },
    { Key: 'org-forge:import-sso-admin-set', Value: 'ps-1111111111111111' },
    { Key: 'org-forge:import-sso-debug-set', Value: 'ps-2222222222222222' },
  ]);
  expect(() => makeAssignmentScopeTags(binding, { ...owner, Tags: [] }, template, instance)).toThrow();
  expect(() => makeAssignmentScopeTags(binding, owner, template, instance.replace('1234', 'ffff'))).toThrow();
});

test('the automatic handler binds the native assignment scope only after eligibility', async () => {
  const { deps, events } = fixture();
  const handle = makeSetupHandler({ ...deps, bindAssignmentScope: async () => { events.push('scope assignments'); } });
  await expect(handle({ candidateAccountId, permissionSetId: 'arbitrary' })).rejects.toThrow();
  expect(events).toEqual([]);
  await handle({ candidateAccountId });
  expect(events.at(-1)).toBe('scope assignments');
});
