import * as cdk from 'aws-cdk-lib';
import * as identitystore from 'aws-cdk-lib/aws-identitystore';
import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';

export interface AccessStackAssignment {
  group: string;
  permissionSet: string;
  targetAccountId: string;
}
export interface OrgForgeAccessStackProps extends cdk.StackProps {
  instanceArn: string;
  identityStoreId: string;
  permissionSets: Record<string, { sessionHours: number; policies: string[] }>;
  permissionSetArns?: Record<string, string>;
  groups?: string[];
  groupIds?: Record<string, string>;
  assignments: AccessStackAssignment[];
  scopeTag: string;
}

const stableId = (name: string) => name.replace(/[^a-zA-Z0-9]+/g, '');

export function permissionSetOutputKey(name: string): string { return `PermissionSet${stableId(name)}Arn`; }

/** delegate-owned stage name for groups + member assignments (deployed in org-infra). */
export const DELEGATED_ACCESS_STACK = 'OrgForgeAccessStack';
/** Management ownership stage: creates the permission sets management uses. */
export const MGMT_OWNERSHIP_STACK = 'OrgForgeAccessOwnershipStack';
/** Management assignments stage: groups (created or referenced) + management assignments. */
export const MGMT_ASSIGNMENTS_STACK = 'OrgForgeAccessAssignmentsStack';

/** Identity Center permission sets, groups (created or referenced), and account assignments. */
export class OrgForgeAccessStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeAccessStackProps) {
    super(scope, id, props);
    const assignments = props.assignments ?? [];
    const hasGroups = props.groups !== undefined;
    const hasIds = props.groupIds !== undefined;
    // Sets-only mode must be explicit (an empty assignments list): a stack
    // built without group sources AND without assignments is a mistake.
    const setsOnly = props.assignments !== undefined && props.assignments.length === 0 && !hasGroups && !hasIds;
    if (!(setsOnly) && hasGroups === hasIds) {
      throw new Error('exactly one of groups / groupIds is required');
    }

    const groupRefs: Record<string, string> = {};
    for (const name of props.groups ?? []) {
      const group = new identitystore.CfnGroup(this, `Group${stableId(name)}`, {
        identityStoreId: props.identityStoreId,
        displayName: name,
      });
      // IdentityStore Group Ref returns `GroupId|IdentityStoreId`; assignments
      // must use the GroupId attribute alone.
      groupRefs[name] = group.attrGroupId;
      new cdk.CfnOutput(this, `GroupId${stableId(name)}`, { value: group.attrGroupId });
    }
    for (const [name, groupId] of Object.entries(props.groupIds ?? {})) {
      groupRefs[name] = groupId;
    }

    const setArns: Record<string, string> = {};
    for (const [name, set] of Object.entries(props.permissionSets)) {
      const existing = props.permissionSetArns?.[name];
      if (existing) {
        setArns[name] = existing;
        continue;
      }
      const permissionSet = new sso.CfnPermissionSet(this, `PermissionSet${stableId(name)}`, {
        instanceArn: props.instanceArn,
        name,
        sessionDuration: `PT${set.sessionHours}H`,
        managedPolicies: set.policies,
      });
      setArns[name] = permissionSet.attrPermissionSetArn;
      new cdk.CfnOutput(this, permissionSetOutputKey(name), { value: permissionSet.attrPermissionSetArn });
    }

    let index = 0;
    for (const assignment of assignments) {
      index += 1;
      if (!(assignment.group in groupRefs)) {
        throw new Error(`assignment references unknown group '${assignment.group}'`);
      }
      if (!(assignment.permissionSet in setArns)) {
        throw new Error(`assignment references unknown permission set '${assignment.permissionSet}'`);
      }
      new sso.CfnAssignment(this, `Assignment${index}`, {
        instanceArn: props.instanceArn,
        permissionSetArn: setArns[assignment.permissionSet],
        principalType: 'GROUP',
        principalId: groupRefs[assignment.group],
        targetType: 'AWS_ACCOUNT',
        targetId: assignment.targetAccountId,
      });
    }
  }
}
