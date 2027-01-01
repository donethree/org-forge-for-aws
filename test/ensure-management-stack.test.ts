import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { rootTemplate as bootstrapTemplate } from './fixtures/rendering.js';
import {
  buildDeploymentTrustTemplate,
  describeStackOrNull,
  ensureDeploymentTrust,
  ensureManagementStack,
} from '../lib/bootstrap/ensure-management-stack.js';
import type { OrganizationConfig } from '../lib/config/schema.js';
import example from './fixtures/config.js';
import { inventoryFixture } from './fixtures/inventory.js';
import { initialManifest, manifestTemplate } from '../lib/inventory/manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { missingRoot } from './fixtures/genesis-native.js';

const exampleConfig = example as unknown as OrganizationConfig;

const STACK = 'OrgForgeBootstrapStack';

function minimalTemplate() {
  return {
    Metadata: { OrgForgeInventory: inventoryFixture() },
    Resources: {
      ApplicationsOU: { Type: 'AWS::Organizations::OrganizationalUnit', Properties: { Name: 'Applications', ParentId: 'r-ab12' } },
      OrgForgeDeploymentRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: 'OrgForgeDeploymentRole',
          AssumeRolePolicyDocument: {
            Statement: [{ Effect: 'Allow', Principal: { AWS: { 'Fn::Join': ['', ['arn:aws:iam::', { Ref: 'AWS::AccountId' }, ':root']] } }, Action: 'sts:AssumeRole' }],
          },
        },
      },
    },
    Outputs: {
      OrgInfraAccountId: { Value: '222222222222' },
      SourceAccountId: { Value: '333333333333' },
      InfrastructureOuId: { Value: 'ou-infra' },
      ApplicationsOuId: { Value: { Ref: 'ApplicationsOU' } },
    },
  };
}

function synthDirWithTemplate() {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-'));
  writeFileSync(join(dir, 'OrgForgeBootstrapStack.template.json'), JSON.stringify(minimalTemplate()));
  return dir;
}

function fakeRun() {
  return vi.fn().mockResolvedValue({ stdout: '', exitCode: 0 });
}

function outputsStack(status = 'CREATE_COMPLETE') {
  return {
    StackName: STACK,
    StackStatus: status,
    EnableTerminationProtection: true,
    Outputs: [
      { OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' },
      { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
      { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-infra' },
      { OutputKey: 'ApplicationsOuId', OutputValue: 'ou-apps' },
    ],
  };
}

test('creates stack when absent and returns outputs', async () => {
  const dir = synthDirWithTemplate();
  const run = fakeRun();
  const cfn = {
    describeStacks: vi.fn().mockRejectedValueOnce(missingRoot()).mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn().mockResolvedValue({}),
    waitFor: vi.fn().mockResolvedValue({}),
  };
  const result = await ensureManagementStack(
    { cfn, run, synthDir: dir },
    { config: exampleConfig, rootId: 'r-ab12' },
  );
  expect(result).toEqual({ ouIds: { infrastructure: 'ou-infra', applications: 'ou-apps' }, accountIds: { orgInfra: '222222222222', source: '333333333333' } });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetType: 'CREATE' }));
  const createdName = cfn.createChangeSet.mock.calls[0][0].ChangeSetName;
  expect(cfn.executeChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetName: createdName }));
  expect(run).toHaveBeenCalledWith('pnpm', ['synth', STACK, '-c', 'orgForgeBootstrap=true'], expect.anything());
});

test.each([{}, { Stacks: [] }, { Stacks: [outputsStack(), outputsStack()] }, missingRoot('AnotherStack'), new Error('AccessDenied')])(
  'uncertain named-root evidence never submits a CREATE', async (response) => {
    const cfn = { describeStacks: vi.fn(async () => { if (response instanceof Error) throw response; return response; }),
      createChangeSet: vi.fn(), executeChangeSet: vi.fn(), waitFor: vi.fn() };
    await expect(ensureManagementStack({ cfn, run: fakeRun(), synthDir: synthDirWithTemplate() },
      { config: exampleConfig, rootId: 'r-ab12' })).rejects.toThrow();
    expect(cfn.createChangeSet).not.toHaveBeenCalled();
  });

test('updates existing stack without recreating accounts', async () => {
  const dir = synthDirWithTemplate();
  const emptyChange = Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
  const cfn = {
    getTemplate: vi.fn().mockResolvedValue({ TemplateBody: JSON.stringify(minimalTemplate()) }),
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockRejectedValueOnce(emptyChange),
    executeChangeSet: vi.fn(),
    waitFor: vi.fn(),
  };
  const result = await ensureManagementStack(
    { cfn, run: fakeRun(), synthDir: dir },
    { config: exampleConfig, rootId: 'r-ab12' },
  );
  expect(result.accountIds.orgInfra).toBe('222222222222');
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetType: 'UPDATE' }));
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('asynchronous empty change set is a no-op before execution', async () => {
  const dir = synthDirWithTemplate();
  const lateEmpty = Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
  const cfn = {
    getTemplate: vi.fn().mockResolvedValue({ TemplateBody: JSON.stringify(minimalTemplate()) }),
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn(),
    waitFor: vi.fn().mockRejectedValueOnce(lateEmpty),
  };
  const result = await ensureManagementStack(
    { cfn, run: fakeRun(), synthDir: dir },
    { config: exampleConfig, rootId: 'r-ab12' },
  );
  expect(result.accountIds.source).toBe('333333333333');
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('rollback-failed stack errors with recovery pointer', async () => {
  const dir = synthDirWithTemplate();
  const cfn = {
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack('ROLLBACK_COMPLETE')] }),
    createChangeSet: vi.fn(),
    executeChangeSet: vi.fn(),
    waitFor: vi.fn(),
  };
  await expect(
    ensureManagementStack({ cfn, run: fakeRun(), synthDir: dir }, { config: exampleConfig, rootId: 'r-ab12' }),
  ).rejects.toThrow(/recovery/i);
  expect(cfn.createChangeSet).not.toHaveBeenCalled();
  expect(cfn.executeChangeSet).not.toHaveBeenCalled();
});

test('deployment trust update narrows to exact role', async () => {
  const dir = synthDirWithTemplate();
  const cfn = {
    getTemplate: vi.fn().mockResolvedValue({ TemplateBody: JSON.stringify(minimalTemplate()) }),
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn().mockResolvedValue({}),
    waitFor: vi.fn().mockResolvedValue({}),
  };
  await ensureDeploymentTrust(cfn, STACK, 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  const submitted = JSON.stringify(cfn.createChangeSet.mock.calls[0][0]);
  expect(submitted).toContain('arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  expect(submitted).not.toContain('"*"');
});

test('buildDeploymentTrustTemplate replaces the root principal with the exact role', () => {
  const out = buildDeploymentTrustTemplate(JSON.stringify(minimalTemplate()), 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  const parsed = JSON.parse(out) as {
    Resources: Record<string, { Properties: { AssumeRolePolicyDocument: { Statement: { Principal: { AWS: unknown } }[] } } }>;
  };
  const statement = parsed.Resources.OrgForgeDeploymentRole.Properties.AssumeRolePolicyDocument.Statement[0];
  expect(statement.Principal.AWS).toBe('arn:aws:iam::222222222222:root');
  expect(JSON.stringify(statement)).toContain('aws:PrincipalArn');
  expect(JSON.stringify(statement)).not.toContain('111111111111:root');
});

test('buildDeploymentTrustTemplate finds the role by RoleName independently of its native logical ID', () => {
  const template = bootstrapTemplate();
  const manifest = initialManifest(inventoryFixture().installation, template);
  manifest.accounts['foundation/org-infra'].accountId = '222222222222';
  const templateJson = JSON.stringify(manifestTemplate(template, manifest));
  const out = buildDeploymentTrustTemplate(templateJson, 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  const parsed = JSON.parse(out) as {
    Resources: Record<string, { Type?: string; Properties?: { RoleName?: string; AssumeRolePolicyDocument?: { Statement: { Principal: { AWS: unknown } }[] } } }>;
  };
  const entry = Object.values(parsed.Resources).find((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeDeploymentRole');
  expect(entry).toBeTruthy();
  const statement = entry!.Properties!.AssumeRolePolicyDocument!.Statement[0];
  expect(statement.Principal.AWS).toBe('arn:aws:iam::222222222222:root');
  expect(JSON.stringify(statement)).toContain('arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole');
  expect(JSON.stringify(statement)).not.toContain('111111111111:root');
});

test('buildDeploymentTrustTemplate throws when the role is absent', () => {
  const template = minimalTemplate();
  delete (template.Resources as Record<string, unknown>).OrgForgeDeploymentRole;
  expect(() => buildDeploymentTrustTemplate(JSON.stringify(template), 'arn:aws:iam::222222222222:role/OrgForgeDeployBuildRole')).toThrow(/OrgForgeDeploymentRole trust/);
});

test('missing stack describes as absent, not throw', async () => {  const missing = Object.assign(new Error('Stack with id OrgForgeBootstrapStack does not exist'), { name: 'ValidationError' });
  const cfn = { describeStacks: vi.fn().mockRejectedValue(missing) };
  await expect(describeStackOrNull(cfn, STACK)).resolves.toBeNull();
});

test('other describe errors propagate', async () => {
  const cfn = { describeStacks: vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { name: 'ThrottlingException' })) };
  await expect(describeStackOrNull(cfn, STACK)).rejects.toThrow(/boom/);
});
