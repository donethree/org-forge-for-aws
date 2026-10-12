import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import {
  buildDeploymentTrustTemplate,
  describeStackOrNull,
  ensureDeploymentTrust,
  ensureManagementStack,
} from '../lib/bootstrap/ensure-management-stack.js';
import type { OrganizationConfig } from '../lib/config/schema.js';
import example from '../config/organization.config.example.js';

const exampleConfig = example as unknown as OrganizationConfig;

const STACK = 'OrgForgeBootstrapStack';

function minimalTemplate() {
  return {
    Resources: {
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
      ApplicationsOuId: { Value: 'ou-apps' },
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
  const cfn = {
    describeStacks: vi.fn().mockResolvedValueOnce({ Stacks: [] }).mockResolvedValueOnce({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn().mockResolvedValue({}),
    waitFor: vi.fn().mockResolvedValue({}),
  };
  const result = await ensureManagementStack(
    { cfn, run: fakeRun(), synthDir: dir },
    { config: exampleConfig, rootId: 'r-ab12' },
  );
  expect(result).toEqual({ ouIds: { infrastructure: 'ou-infra', applications: 'ou-apps' }, accountIds: { orgInfra: '222222222222', source: '333333333333' } });
  expect(cfn.createChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetType: 'CREATE' }));
  const createdName = cfn.createChangeSet.mock.calls[0][0].ChangeSetName;
  expect(cfn.executeChangeSet).toHaveBeenCalledWith(expect.objectContaining({ ChangeSetName: createdName }));
});

test('updates existing stack without recreating accounts', async () => {
  const dir = synthDirWithTemplate();
  const emptyChange = Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
  const cfn = {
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

test('no-change reported at execute time is still a no-op success', async () => {
  const dir = synthDirWithTemplate();
  const lateEmpty = Object.assign(new Error('No updates are to be performed'), { name: 'ValidationError' });
  const cfn = {
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn().mockRejectedValueOnce(lateEmpty),
    waitFor: vi.fn(),
  };
  const result = await ensureManagementStack(
    { cfn, run: fakeRun(), synthDir: dir },
    { config: exampleConfig, rootId: 'r-ab12' },
  );
  expect(result.accountIds.source).toBe('333333333333');
  expect(cfn.waitFor).not.toHaveBeenCalled();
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
    describeStacks: vi.fn().mockResolvedValue({ Stacks: [outputsStack()] }),
    createChangeSet: vi.fn().mockResolvedValue({}),
    executeChangeSet: vi.fn().mockResolvedValue({}),
    waitFor: vi.fn().mockResolvedValue({}),
  };
  await ensureDeploymentTrust(cfn, STACK, 'arn:aws:iam::222222222222:role/OrgForgePipelineDeployRole', { synthDir: dir });
  const submitted = JSON.stringify(cfn.createChangeSet.mock.calls[0][0]);
  expect(submitted).toContain('arn:aws:iam::222222222222:role/OrgForgePipelineDeployRole');
  expect(submitted).not.toContain('"*"');
});

test('buildDeploymentTrustTemplate keeps root and adds exact role', () => {
  const out = buildDeploymentTrustTemplate(JSON.stringify(minimalTemplate()), 'arn:aws:iam::2:role/X');
  expect(out).toContain('arn:aws:iam::2:role/X');
  expect(out).toContain('Fn::Join');
});

test('missing stack describes as absent, not throw', async () => {  const missing = Object.assign(new Error('Stack with id OrgForgeBootstrapStack does not exist'), { name: 'ValidationError' });
  const cfn = { describeStacks: vi.fn().mockRejectedValue(missing) };
  await expect(describeStackOrNull(cfn, STACK)).resolves.toBeNull();
});

test('other describe errors propagate', async () => {
  const cfn = { describeStacks: vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { name: 'ThrottlingException' })) };
  await expect(describeStackOrNull(cfn, STACK)).rejects.toThrow(/boom/);
});
