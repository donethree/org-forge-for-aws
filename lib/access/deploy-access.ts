/** Map `GroupId<Name>` stack outputs back to group names. */
export function resolveGroupIds(outputs: Record<string, string>): Record<string, string> {
  const groups: Record<string, string> = {};
  for (const [key, value] of Object.entries(outputs)) {
    const match = /^GroupId([A-Za-z0-9]+)$/.exec(key);
    if (match) groups[match[1]] = value;
  }
  return groups;
}

function actionsOf(statement: { Action?: string | string[] }): string[] {
  const action = statement.Action ?? [];
  return (Array.isArray(action) ? action : [action]).map((a) => a.toLowerCase());
}

/** Refuse to adopt a candidate that does not deny both leave and self-close. */
export function verifyAdoptedContent(policyContent: unknown): void {
  const statements = (policyContent as { Statement?: { Effect?: string; Action?: string | string[] }[] })?.Statement ?? [];
  const denies = new Set(
    statements.filter((s) => s.Effect === 'Deny').flatMap((s) => actionsOf(s as { Action?: string | string[] })),
  );
  for (const required of ['organizations:leaveorganization', 'account:closeaccount']) {
    if (!denies.has(required)) {
      throw new Error(`adopted policy content does not deny ${required}: refusing to adopt blindly`);
    }
  }
}

export interface AttachmentOrgs {
  listTargets(policyId: string): Promise<string[]>;
  attachPolicy(policyId: string, targetId: string): Promise<void>;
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
