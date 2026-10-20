import { expect, test } from 'vitest';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';

test('SSO-only discovery filters every page and deduplicates accounts without considering unrelated delegates', async () => {
  const inputs: any[] = [];
  const client = { async send(command: any) {
    inputs.push(command.input);
    if (command.input.ServicePrincipal !== 'sso.amazonaws.com') return { DelegatedAdministrators: [{ Id: '999999999999' }] };
    return command.input.NextToken ? { DelegatedAdministrators: [{ Id: '222222222222' }, { Id: '333333333333' }] }
      : { DelegatedAdministrators: [{ Id: '222222222222' }], NextToken: 'second' };
  } } as unknown as OrganizationsClient;
  expect(await listSsoDelegatedAccounts(client)).toEqual(['222222222222', '333333333333']);
  expect(inputs).toEqual([{ ServicePrincipal: 'sso.amazonaws.com' }, { ServicePrincipal: 'sso.amazonaws.com', NextToken: 'second' }]);
});

test.each(['AccessDenied', 'repeated-token', 'missing-id'])('incomplete delegation discovery refuses rather than reporting no delegate: %s', async (condition) => {
  const client = { async send() {
    if (condition === 'AccessDenied') throw new Error('AccessDenied');
    if (condition === 'missing-id') return { DelegatedAdministrators: [{}] };
    return { DelegatedAdministrators: [], NextToken: 'same' };
  } } as unknown as OrganizationsClient;
  await expect(listSsoDelegatedAccounts(client)).rejects.toThrow();
});
