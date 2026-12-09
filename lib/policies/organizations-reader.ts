import { DescribePolicyCommand, ListAccountsCommand, ListAccountsForParentCommand, ListOrganizationalUnitsForParentCommand, ListPoliciesCommand,
  ListPoliciesForTargetCommand, ListRootsCommand, ListTargetsForPolicyCommand, type OrganizationsClient,
  type PolicySummary } from '@aws-sdk/client-organizations';
import type { InstallationIdentity } from '../inventory/types.js';
import { ouIdPattern, policyIdPattern, rootIdPattern, type ScpHierarchy, type ScpOrgReaders } from './evidence.js';

async function pages<T, U>(read: (token?: string) => Promise<{ items?: T[]; next?: string }>, map: (item: T) => U, key: (item: U) => string): Promise<U[]> {
  const seen = new Set<string>(); const ids = new Set<string>(); const result: U[] = [];
  let token: string | undefined;
  for (let count = 0; count < 10_000; count++) {
    const { items, next } = await read(token);
    for (const item of items ?? []) {
      const entry = map(item), id = key(entry);
      if (ids.has(id)) throw new Error(`duplicate Organizations inventory item ${id}`);
      ids.add(id); result.push(entry);
    }
    if (next == null) return result;
    if (!next || seen.has(next)) throw new Error('invalid Organizations pagination token');
    seen.add(next); token = next;
  }
  throw new Error('Organizations pagination exceeded evidence limit');
}

export function createScpOrgReaders(orgs: Pick<OrganizationsClient, 'send'>): ScpOrgReaders & {
  listRoot(installation: InstallationIdentity): Promise<Pick<ScpHierarchy, 'rootId' | 'scpEnabled'>>;
} {
  const checkArn = (arn: string | undefined, installation: InstallationIdentity, path: string) => {
    if (arn !== `arn:aws:organizations::${installation.managementAccountId}:${path}`) throw new Error(`foreign or incomplete Organizations identity: ${path}`);
  };
  const policy = (summary: PolicySummary | undefined, binding: InstallationIdentity) => {
    const { Id: id, Name: name, AwsManaged: awsManaged, Type: type, Arn: arn } = summary ?? {};
    if (!id || !policyIdPattern.test(id) || !name || typeof awsManaged !== 'boolean' || type !== 'SERVICE_CONTROL_POLICY') throw new Error('incomplete SCP summary');
    if (awsManaged) {
      if (arn !== `arn:aws:organizations::aws:policy/service_control_policy/${id}`) throw new Error(`invalid AWS-managed SCP ARN: ${id}`);
    } else checkArn(arn, binding, `policy/${binding.organizationId}/service_control_policy/${id}`);
    return { id, name, awsManaged };
  };
  const account = ({ Id, Arn }: { Id?: string; Arn?: string }, binding: InstallationIdentity) => {
    if (!Id || !/^\d{12}$/.test(Id)) throw new Error('incomplete Organizations account');
    checkArn(Arn, binding, `account/${binding.organizationId}/${Id}`);
    return Id;
  };
  const listRoot = async (binding: InstallationIdentity) => {
    const roots = await pages(async (NextToken) => {
      const page = await orgs.send(new ListRootsCommand({ NextToken }));
      return { items: page.Roots, next: page.NextToken };
    }, (r) => {
      if (!r.Id || !rootIdPattern.test(r.Id)) throw new Error('invalid Organizations root ID');
      checkArn(r.Arn, binding, `root/${binding.organizationId}/${r.Id}`);
      const matches = r.PolicyTypes?.filter(({ Type }) => Type === 'SERVICE_CONTROL_POLICY') ?? [];
      if (matches.length > 1) throw new Error('ambiguous SCP policy type state');
      return { rootId: r.Id, scpEnabled: matches[0]?.Status === 'ENABLED' };
    }, (r) => r.rootId);
    if (roots.length !== 1) throw new Error('expected one verified Organizations root');
    return roots[0];
  };
  return {
    listRoot,
    async readHierarchy(binding) {
      const { rootId, scpEnabled } = await listRoot(binding);
      const ous: ScpHierarchy['ous'] = [], accounts: ScpHierarchy['accounts'] = [];
      const seen = new Set([rootId]);
      const queue = [rootId];
      for (const parentId of queue) {
        const children = await pages(async (NextToken) => {
          const page = await orgs.send(new ListOrganizationalUnitsForParentCommand({ ParentId: parentId, NextToken }));
          return { items: page.OrganizationalUnits, next: page.NextToken };
        }, ({ Id: id, Arn: arn, Name: name }) => {
          if (!id || !ouIdPattern.test(id) || !name) throw new Error('incomplete Organizations OU');
          checkArn(arn, binding, `ou/${binding.organizationId}/${id}`);
          return { id, parentId, name };
        }, (ou) => ou.id);
        const members = await pages(async (NextToken) => {
          const page = await orgs.send(new ListAccountsForParentCommand({ ParentId: parentId, NextToken }));
          return { items: page.Accounts, next: page.NextToken };
        }, (a) => ({ id: account(a, binding), parentId }), (a) => a.id);
        for (const { id } of [...children, ...members]) {
          if (seen.has(id)) throw new Error(`duplicate or cyclic Organizations child ${id}`);
          seen.add(id);
        }
        for (const { id } of children) queue.push(id);
        ous.push(...children); accounts.push(...members);
        if (ous.length > 2000 || accounts.length > 50_000) throw new Error('Organizations hierarchy exceeded evidence limit');
      }
      const allAccounts = await pages(async (NextToken) => {
        const page = await orgs.send(new ListAccountsCommand({ NextToken }));
        return { items: page.Accounts, next: page.NextToken };
      }, (a) => account(a, binding), (id) => id);
      if (allAccounts.length !== accounts.length || allAccounts.some((id) => !seen.has(id))) {
        throw new Error('Organizations account inventory and hierarchy disagree; refusing incomplete SCP membership');
      }
      return { rootId, scpEnabled, ous: ous.sort((a, b) => a.id.localeCompare(b.id)), accounts: accounts.sort((a, b) => a.id.localeCompare(b.id)) };
    },
    listScpPolicies: (binding) => pages(async (NextToken) => {
      const page = await orgs.send(new ListPoliciesCommand({ Filter: 'SERVICE_CONTROL_POLICY', NextToken }));
      return { items: page.Policies, next: page.NextToken };
    }, (p) => policy(p, binding), (p) => p.id),
    listPoliciesForTarget: (TargetId, binding) => pages(async (NextToken) => {
      const page = await orgs.send(new ListPoliciesForTargetCommand({ TargetId, Filter: 'SERVICE_CONTROL_POLICY', NextToken }));
      return { items: page.Policies, next: page.NextToken };
    }, (p) => policy(p, binding), (p) => p.id),
    listTargetsForPolicy: (PolicyId, binding) => pages(async (NextToken) => {
      const page = await orgs.send(new ListTargetsForPolicyCommand({ PolicyId, NextToken }));
      return { items: page.Targets, next: page.NextToken };
    }, ({ TargetId: id, Arn: arn, Type: type }) => {
      const kind = id && (rootIdPattern.test(id) && type === 'ROOT' ? 'root' : ouIdPattern.test(id) && type === 'ORGANIZATIONAL_UNIT' ? 'ou' :
        /^\d{12}$/.test(id) && type === 'ACCOUNT' ? 'account' : null);
      if (!id || !kind) throw new Error('incomplete SCP target identity');
      checkArn(arn, binding, `${kind}/${binding.organizationId}/${id}`);
      return id;
    }, (id) => id),
    async describePolicy(PolicyId, binding) {
      const out = await orgs.send(new DescribePolicyCommand({ PolicyId }));
      const summary = policy(out.Policy?.PolicySummary, binding);
      const document: unknown = JSON.parse(out.Policy?.Content ?? 'null');
      if (summary.id !== PolicyId || !document || typeof document !== 'object' || Array.isArray(document)) throw new Error(`incomplete SCP document: ${PolicyId}`);
      return { ...summary, document: document as Record<string, unknown> };
    },
  };
}
