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
  groups?: string[];
  groupIds?: Record<string, string>;
  assignments: AccessStackAssignment[];
  scopeTag: string;
}

const stableId = (name: string) => name.replace(/[^a-zA-Z0-9]+/g, '');

/** Management-side access stack name (assignments only, groups referenced). */
export const MGMT_ACCESS_STACK = 'OrgForgeAccessManagementStack';

/** Identity Center permission sets, groups (created or referenced), and account assignments. */
export class OrgForgeAccessStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeAccessStackProps) {
    super(scope, id, props);
    const hasGroups = props.groups !== undefined;
    const hasIds = props.groupIds !== undefined;
    if (hasGroups === hasIds) {
      throw new Error('exactly one of groups / groupIds is required');
    }
    for (const assignment of props.assignments) {
      if ((props.groups && !props.groups.includes(assignment.group)) || (props.groupIds && !(assignment.group in props.groupIds))) {
        throw new Error(`assignment references unknown group '${assignment.group}'`);
      }
      if (!(assignment.permissionSet in props.permissionSets)) {
        throw new Error(`assignment references unknown permission set '${assignment.permissionSet}'`);
      }
    }

    const groupRefs: Record<string, string> = {};
    for (const name of props.groups ?? []) {
      const group = new identitystore.CfnGroup(this, `Group${stableId(name)}`, {
        identityStoreId: props.identityStoreId,
        displayName: name,
      });
      groupRefs[name] = group.ref;
      new cdk.CfnOutput(this, `GroupId${stableId(name)}`, { value: group.attrGroupId });
    }
    for (const [name, groupId] of Object.entries(props.groupIds ?? {})) {
      groupRefs[name] = groupId;
    }

    const setArns: Record<string, string> = {};
    for (const [name, set] of Object.entries(props.permissionSets)) {
      const permissionSet = new sso.CfnPermissionSet(this, `PermissionSet${stableId(name)}`, {
        instanceArn: props.instanceArn,
        name,
        sessionDuration: `PT${set.sessionHours}H`,
        managedPolicies: set.policies,
      });
      setArns[name] = permissionSet.attrPermissionSetArn;
    }

    let index = 0;
    for (const assignment of props.assignments) {
      index += 1;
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
