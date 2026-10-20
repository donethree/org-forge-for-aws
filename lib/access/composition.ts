import type { Construct } from 'constructs';
import type { OrganizationConfig } from '../config/schema.js';
import type { GeneratedConfig } from '../config/generate.js';
import { OrgForgeAccessResourcesStack } from './access-stack.js';
import { OrgForgeAccessAssignmentsStack } from './assignment-stack.js';
import { DELEGATED_ACCESS_STACK, MEMBER_ASSIGNMENTS_STACK } from './permission-set-outputs.js';
import { MANAGEMENT_PERMISSION_SET, resolveAccessAssignments } from './resolve-access.js';

export function composeDelegatedAccess(scope: Construct, input: { config: OrganizationConfig; generated: GeneratedConfig }) {
  const { config, generated } = input;
  if (!config.identity.enabled) return undefined;
  const ownedArn = generated.identityCenter.permissionSetArns?.[MANAGEMENT_PERMISSION_SET];
  if (!ownedArn) throw new Error(`missing management-owned permission-set ARN '${MANAGEMENT_PERMISSION_SET}'`);
  const resources = new OrgForgeAccessResourcesStack(scope, DELEGATED_ACCESS_STACK, {
    instanceArn: generated.identityCenter.instanceArn, identityStoreId: generated.identityCenter.identityStoreId,
    groups: config.identity.groups,
    permissionSets: Object.fromEntries(Object.entries(config.identity.permissionSets).filter(([name]) => name !== MANAGEMENT_PERMISSION_SET)),
  });
  const assignments = new OrgForgeAccessAssignmentsStack(scope, MEMBER_ASSIGNMENTS_STACK, {
    instanceArn: generated.identityCenter.instanceArn, groupIds: resources.groupIds,
    permissionSetArns: { ...resources.permissionSetArns, [MANAGEMENT_PERMISSION_SET]: ownedArn },
    assignments: resolveAccessAssignments(input).member.map((a) => ({ group: a.group, permissionSet: a.permissionSet, targetAccountId: a.accountId })),
  });
  return { resources, assignments };
}
