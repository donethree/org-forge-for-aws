import { CloseAccountCommand, DescribeAccountCommand, DescribeOrganizationCommand, ListAccountsCommand,
  type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import { GetRoleCommand, type IAMClient } from '@aws-sdk/client-iam';
import type { RetireOrgs } from './retire-account.js';

export async function readRetirementRole(client: IAMClient, arn: string) {
  const RoleName = /^arn:aws:iam::\d{12}:role\/([\w+=,.@-]{1,64})$/.exec(arn)?.[1];
  if (!RoleName) throw new Error('invalid retirement role identity');
  const { Role } = await client.send(new GetRoleCommand({ RoleName }));
  if (Role?.Arn !== arn || !Role.RoleId || !Role.AssumeRolePolicyDocument) throw new Error('incomplete or different retirement role identity');
  const policy = Role.AssumeRolePolicyDocument;
  try {
    const trust: unknown = JSON.parse(/^\s*\{/.test(policy) ? policy : decodeURIComponent(policy));
    return { arn, roleId: Role.RoleId, trust };
  } catch { throw new Error('unreadable retirement role trust document'); }
}

export function createRetirementAdapter(input: { orgs: OrganizationsClient; sts: STSClient }): RetireOrgs {
  return {
    async getCallerAccountId() { return (await input.sts.send(new GetCallerIdentityCommand({}))).Account ?? ''; },
    async getOrganizationId() { return (await input.orgs.send(new DescribeOrganizationCommand({}))).Organization?.Id ?? ''; },
    async listAccountIds() {
      const ids = new Set<string>();
      const seen = new Set<string>();
      let token: string | undefined;
      do {
        const page = await input.orgs.send(new ListAccountsCommand(token ? { NextToken: token } : {}));
        for (const account of page.Accounts ?? []) if (account.Id) ids.add(account.Id);
        token = page.NextToken;
        if (token && seen.has(token)) throw new Error('Organizations repeated membership pagination token');
        if (token) seen.add(token);
      } while (token);
      return [...ids];
    },
    async describeAccount(accountId) {
      const result = await input.orgs.send(new DescribeAccountCommand({ AccountId: accountId }));
      return { status: result.Account?.State ?? result.Account?.Status ?? 'UNKNOWN' };
    },
    async closeAccount(accountId) { await input.orgs.send(new CloseAccountCommand({ AccountId: accountId })); },
  };
}
