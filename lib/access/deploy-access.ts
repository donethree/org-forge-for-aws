import { groupOutputKey } from './permission-set-outputs.js';

/** Hashes are not reversible: resolve exact configured names through the encoder. */
export function resolveGroupIds(names: string[], outputs: Record<string, string>): Record<string, string> {
  return Object.fromEntries([...new Set(names)].map((name) => {
    const value = outputs[groupOutputKey(name)];
    if (!value) throw new Error(`missing group ID for '${name}' in delegated outputs`);
    return [name, value];
  }));
}

/** Refuse to adopt a candidate that does not deny both leave and self-close. */
export function verifyAdoptedContent(policyContent: unknown): void {
  const raw = (policyContent as { Statement?: unknown })?.Statement;
  const statements = (Array.isArray(raw) ? raw : [raw]).filter(Boolean) as {
    Effect?: string;
    Action?: string | string[];
    NotAction?: unknown;
    Resource?: string | string[];
    Condition?: unknown;
  }[];
  if (statements.some((s) => s.Effect === 'Deny' && s.NotAction !== undefined)) {
    throw new Error('adopted policy uses NotAction: refusing to adopt blindly');
  }
  const covered = new Set<string>();
  for (const statement of statements.filter((s) => s.Effect === 'Deny')) {
    if (statement.Condition !== undefined) {
      throw new Error('adopted policy deny carries a Condition: refusing to adopt blindly');
    }
    const resources = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource ?? ''];
    if (!resources.includes('*')) {
      throw new Error(`adopted policy deny is Resource-scoped (${resources.join(',')}): refusing to adopt blindly`);
    }
    const actions = statement.Action === undefined ? [] : Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    for (const action of actions) covered.add(action.toLowerCase());
  }
  for (const required of ['organizations:leaveorganization', 'account:closeaccount']) {
    if (!covered.has(required)) {
      throw new Error(`adopted policy content does not deny ${required}: refusing to adopt blindly`);
    }
  }
}

import { ListTargetsForPolicyCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';

export interface AttachmentOrgs {
  listTargets(policyId: string): Promise<string[]>;
  attachPolicy(policyId: string, targetId: string): Promise<void>;
}

/** List every target of a policy across pages (default page is 100). */
export async function listPolicyTargets(
  client: Pick<OrganizationsClient, 'send'>,
  policyId: string,
): Promise<string[]> {
  const targets: string[] = [];
  let nextToken: string | undefined;
  do {
    const out = (await client.send(new ListTargetsForPolicyCommand({ PolicyId: policyId, NextToken: nextToken }))) as {
      Targets?: { TargetId?: string }[];
      NextToken?: string;
    };
    targets.push(...(out.Targets ?? []).map((t) => t.TargetId ?? ''));
    nextToken = out.NextToken;
  } while (nextToken);
  return targets.filter(Boolean);
}

/** Ensure the adopted baseline is attached to the root; attach only when missing. */
export async function ensureAdoptedAttachment(
  orgs: AttachmentOrgs,
  input: { policyId: string; rootId: string },
): Promise<'already-attached' | 'attached'> {
  const targets = await orgs.listTargets(input.policyId);
  if (targets.includes(input.rootId)) return 'already-attached';
  await orgs.attachPolicy(input.policyId, input.rootId);
  return 'attached';
}
