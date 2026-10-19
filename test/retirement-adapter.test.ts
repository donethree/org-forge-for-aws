import { expect, test } from 'vitest';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import type { STSClient } from '@aws-sdk/client-sts';
import { createRetirementAdapter } from '../lib/lifecycle/retirement-adapter.js';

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
