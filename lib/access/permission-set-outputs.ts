import { createHash } from 'node:crypto';

export const DELEGATED_ACCESS_STACK = 'OrgForgeAccessStack';
export const MEMBER_ASSIGNMENTS_STACK = 'OrgForgeAccessMemberAssignmentsStack';
export const MGMT_OWNERSHIP_STACK = 'OrgForgeAccessOwnershipStack';
export const MGMT_ASSIGNMENTS_STACK = 'OrgForgeAccessAssignmentsStack';

/** Length-bounded CloudFormation identifiers; hashing preserves exact input identity. */
export function accessId(prefix: string, tuple: readonly string[]): string {
  const readable = tuple.map((s) => s.replace(/[^a-zA-Z0-9]/g, '')).join('').slice(0, 64);
  const hash = createHash('sha256').update(JSON.stringify(tuple)).digest('hex').slice(0, 16);
  return `${prefix}${readable}${hash}`;
}

export function permissionSetOutputKey(name: string): string { return `${accessId('PermissionSet', [name])}Arn`; }
export function groupOutputKey(name: string): string { return accessId('GroupId', [name]); }

export function permissionSetArnsFromOutputs(names: string[], outputs: Record<string, string>): Record<string, string> {
  return Object.fromEntries([...new Set(names)].map((name) => {
    const arn = outputs[permissionSetOutputKey(name)];
    if (!arn) throw new Error(`missing permission-set ARN for '${name}' in ownership outputs`);
    return [name, arn];
  }));
}
