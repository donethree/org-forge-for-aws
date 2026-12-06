import { expect, test } from 'vitest';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import type { STSClient } from '@aws-sdk/client-sts';
import type { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetRoleCommand, type IAMClient } from '@aws-sdk/client-iam';
import { createRetirementAdapter, readRetirementRole } from '../lib/lifecycle/retirement-adapter.js';
import { verifyRetirementAssignmentAbsence } from '../lib/lifecycle/retirement-access.js';

test('retirement adapter exhausts membership pages and prefers modern State to legacy Status', async () => {
  const requests: any[] = [];
  const orgs = { async send(command: any) {
    requests.push(command);
    switch (command.constructor.name) {
      case 'ListAccountsCommand': return command.input.NextToken ? { Accounts: [{ Id: '777777777777' }] }
        : { Accounts: [{ Id: '666666666666' }], NextToken: 'next-page' };
      case 'DescribeAccountCommand': return { Account: { State: 'PENDING_CLOSURE', Status: 'ACTIVE' } };
      case 'DescribeOrganizationCommand': return { Organization: { Id: 'o-example' } };
      case 'CloseAccountCommand': return {};
      default: throw new Error('unexpected API');
    }
  } } as unknown as OrganizationsClient;
  const sts = { async send() { return { Account: '111111111111' }; } } as unknown as STSClient;
  const adapter = createRetirementAdapter({ orgs, sts });
  expect(await adapter.listAccountIds()).toEqual(['666666666666', '777777777777']);
  expect(await adapter.describeAccount('666666666666')).toEqual({ status: 'PENDING_CLOSURE' });
  expect(await adapter.getCallerAccountId()).toBe('111111111111');
  expect(await adapter.getOrganizationId()).toBe('o-example');
  await adapter.closeAccount('666666666666');
  expect(requests.find((r) => r.constructor.name === 'CloseAccountCommand').input).toEqual({ AccountId: '666666666666' });
});

test('retirement decodes trust only from the exact IAM role that was requested', async () => {
  const arn = 'arn:aws:iam::333333333333:role/OfD0123456789ab-SourceDeploy';
  const trust = { Version: '2012-10-17', Statement: [] };
  const read = (returnedArn: string) => readRetirementRole({ async send(command: GetRoleCommand) {
    expect(command).toBeInstanceOf(GetRoleCommand);
    expect(command.input).toEqual({ RoleName: 'OfD0123456789ab-SourceDeploy' });
    return { Role: { Arn: returnedArn, RoleId: 'AROAAAAAAAAAAAAAAAAAA', AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify(trust)) } };
  } } as unknown as IAMClient, arn);
  await expect(read(arn)).resolves.toEqual({ arn, roleId: 'AROAAAAAAAAAAAAAAAAAA', trust });
  await expect(read(arn.replace('333333333333', '777777777777'))).rejects.toThrow(/role identity/);
});

const accountId = '666666666666';
const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
const permissionSetArn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456';

function identityCenter(options: { pending?: string; assignment?: boolean; brokenPage?: boolean; emptyInstances?: boolean; primary?: string; setArn?: string } = {}) {
  const reads: string[] = [];
  const setArn = options.setArn ?? permissionSetArn;
  const client = { async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
    const { input, constructor: { name } } = command;
    reads.push(`${name}:${input.NextToken ?? 'start'}`);
    if (name !== 'ListInstancesCommand') expect(input.InstanceArn).toBe(instanceArn);
    switch (name) {
      case 'ListInstancesCommand': return { Instances: options.emptyInstances ? [] : [{ InstanceArn: instanceArn, OwnerAccountId: '111111111111', Status: 'ACTIVE' }] };
      case 'ListRegionsCommand': return input.NextToken ? { Regions: [{ IsPrimaryRegion: true, RegionName: options.primary ?? 'us-west-2', Status: 'ACTIVE' }] }
        : { Regions: [], NextToken: 'regions-next' };
      case 'ListAccountAssignmentCreationStatusCommand':
        expect(input.Filter).toEqual({ Status: 'IN_PROGRESS' });
        return input.NextToken ? { AccountAssignmentsCreationStatus: options.pending ? [{ RequestId: 'request-1', Status: 'IN_PROGRESS' }] : [] }
          : { AccountAssignmentsCreationStatus: [], NextToken: 'pending-next' };
      case 'DescribeAccountAssignmentCreationStatusCommand':
        expect(input.AccountAssignmentCreationRequestId).toBe('request-1');
        return { AccountAssignmentCreationStatus: { RequestId: 'request-1', TargetId: options.pending, TargetType: 'AWS_ACCOUNT', Status: 'IN_PROGRESS' } };
      case 'ListPermissionSetsProvisionedToAccountCommand':
        expect(input).toEqual({ InstanceArn: instanceArn, AccountId: accountId, NextToken: input.NextToken });
        return input.NextToken ? { PermissionSets: [setArn] } : { PermissionSets: [], NextToken: 'sets-next' };
      case 'ListAccountAssignmentsCommand':
        expect(input).toEqual({ InstanceArn: instanceArn, AccountId: accountId, PermissionSetArn: setArn, NextToken: input.NextToken });
        return input.NextToken ? options.brokenPage ? {} : { AccountAssignments: options.assignment ? [{ AccountId: accountId, PermissionSetArn: setArn,
          PrincipalId: 'principal-1', PrincipalType: 'GROUP' }] : [] } : { AccountAssignments: [], NextToken: 'assignments-next' };
      default: throw new Error(`unexpected API ${name}`);
    }
  } } as unknown as SSOAdminClient;
  return { reads, run: (allowNoOrganizationInstance = false) => verifyRetirementAssignmentAbsence(client, {
    accountId, managementAccountId: '111111111111', homeRegion: 'us-west-2', allowNoOrganizationInstance,
  }) };
}

test('a later pending create blocks account closure even before an assignment appears', async () => {
  const f = identityCenter({ pending: accountId });
  await expect(f.run()).rejects.toThrow(/pending assignment/);
  expect(f.reads).not.toContain('ListPermissionSetsProvisionedToAccountCommand:start');
});

test('a live assignment on a later permission-set and assignment page blocks closure', async () => {
  await expect(identityCenter({ assignment: true }).run()).rejects.toThrow(/live assignment/);
});

test('retirement checks assignment pages for valid permission-set IDs with a non-alphanumeric character', async () => {
  const f = identityCenter({ setArn: 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-.234567890123456' });
  await expect(f.run()).resolves.toBeUndefined();
  expect(f.reads.at(-1)).toBe('ListAccountAssignmentsCommand:assignments-next');
});

test('retirement never checks a permission set from another instance', async () => {
  const f = identityCenter({ setArn: 'arn:aws:sso:::permissionSet/ssoins-6543210987654321/ps-1234567890123456' });
  await expect(f.run()).rejects.toThrow(/permission-set identity/);
  expect(f.reads.at(-1)).toBe('ListPermissionSetsProvisionedToAccountCommand:sets-next');
});

test('incomplete Identity Center evidence cannot confirm absence', async () => {
  await expect(identityCenter({ brokenPage: true }).run()).rejects.toThrow(/incomplete/);
  await expect(identityCenter({ emptyInstances: true }).run()).rejects.toThrow(/instance/);
});

test('a visible instance replicated into the home Region does not authorize checking closure from a replica', async () => {
  const f = identityCenter({ primary: 'us-east-1' });
  await expect(f.run()).rejects.toThrow(/primary Region/);
  expect(f.reads).toEqual(['ListInstancesCommand:start', 'ListRegionsCommand:start', 'ListRegionsCommand:regions-next']);
});

test('an explicitly confirmed identity-free installation can settle with no instance returned', async () => {
  const f = identityCenter({ emptyInstances: true });
  await expect(f.run(true)).resolves.toBeUndefined();
  expect(f.reads).toEqual(['ListInstancesCommand:start']);
});

test('all pages can prove absence; pending creates for another account are not a grant to this account', async () => {
  const f = identityCenter({ pending: '777777777777' });
  await expect(f.run()).resolves.toBeUndefined();
  expect(f.reads.at(-1)).toBe('ListAccountAssignmentsCommand:assignments-next');
});
