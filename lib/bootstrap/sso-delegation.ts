import { ListDelegatedAdministratorsCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';

export async function listSsoDelegatedAccounts(client: OrganizationsClient): Promise<string[]> {
  const accounts = new Set<string>();
  const tokens = new Set<string>();
  let token: string | undefined;
  do {
    const page = await client.send(new ListDelegatedAdministratorsCommand({ ServicePrincipal: 'sso.amazonaws.com',
      ...(token ? { NextToken: token } : {}) }));
    for (const account of page.DelegatedAdministrators ?? []) {
      if (!account.Id || !/^\d{12}$/.test(account.Id)) throw new Error('invalid account ID in SSO delegation discovery');
      accounts.add(account.Id);
    }
    token = page.NextToken;
    if (token && tokens.has(token)) throw new Error('Organizations repeated SSO delegation pagination token');
    if (token) tokens.add(token);
  } while (token);
  return [...accounts];
}
