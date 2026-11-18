import { createHash } from 'node:crypto';
import type { OwnedStackSnapshot } from '../inventory/types.js';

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

/** Optional means not created yet, never an owned resource with a lost output. */
export function permissionSetArnsFromOwner(owner: OwnedStackSnapshot,
  input: { required: readonly string[]; optional: readonly string[] }): Record<string, string> {
  const arns = permissionSetArnsFromOutputs([...input.required], owner.outputs);
  for (const name of input.optional) {
    const resources = Object.entries(owner.template.Resources).filter(([, r]) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === name);
    const key = permissionSetOutputKey(name); const arn = owner.outputs[key];
    if (!resources.length && !arn && !owner.template.Outputs?.[key]) continue;
    if (resources.length !== 1) throw new Error(`permission-set ownership resource missing or duplicated for ${name}`);
    const [id, resource] = resources[0];
    const output = owner.template.Outputs?.[key] as { Value?: unknown } | undefined;
    const binding = (output?.Value as { 'Fn::GetAtt'?: unknown } | undefined)?.['Fn::GetAtt'];
    const match = /^arn:aws:sso:::permissionSet\/(ssoins-[a-f0-9]{16})\/ps-[a-f0-9]{16}$/.exec(arn ?? '');
    if (!match || Object.values(arns).includes(arn) || resource.Properties?.InstanceArn !== `arn:aws:sso:::instance/${match[1]}` ||
        !Array.isArray(binding) || binding.length !== 2 || binding[0] !== id || binding[1] !== 'PermissionSetArn') {
      throw new Error(`missing, malformed or conflicting permission-set output for ${name}`);
    }
    arns[name] = arn;
  }
  return arns;
}
