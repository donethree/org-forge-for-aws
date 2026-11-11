import * as cdk from 'aws-cdk-lib';
import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';
import type { AccessStackAssignment } from './access-stack.js';
import { accessId } from './permission-set-outputs.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface OrgForgeAccessAssignmentsStackProps extends cdk.StackProps {
  instanceArn: string;
  groupIds: Record<string, string>;
  permissionSetArns: Record<string, string>;
  assignments: AccessStackAssignment[];
}

export function assignmentLogicalId(a: AccessStackAssignment): string {
  return accessId('Assignment', [a.group, a.permissionSet, a.targetAccountId]);
}

export class OrgForgeAccessAssignmentsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeAccessAssignmentsStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer() });
    const seen = new Set<string>();
    for (const assignment of props.assignments) {
      const logicalId = assignmentLogicalId(assignment);
      if (seen.has(logicalId)) continue;
      const principalId = props.groupIds[assignment.group];
      const permissionSetArn = props.permissionSetArns[assignment.permissionSet];
      if (!principalId) throw new Error(`assignment references unknown group '${assignment.group}'`);
      if (!permissionSetArn) throw new Error(`assignment needs missing permission-set ARN '${assignment.permissionSet}'`);
      new sso.CfnAssignment(this, logicalId, { instanceArn: props.instanceArn, permissionSetArn,
        principalType: 'GROUP', principalId, targetType: 'AWS_ACCOUNT', targetId: assignment.targetAccountId });
      seen.add(logicalId);
    }
  }
}
