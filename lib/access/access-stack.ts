import * as cdk from 'aws-cdk-lib';
import * as identitystore from 'aws-cdk-lib/aws-identitystore';
import * as sso from 'aws-cdk-lib/aws-sso';
import { Construct } from 'constructs';
import { accessId, groupOutputKey, permissionSetOutputKey } from './permission-set-outputs.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface AccessStackAssignment {
  group: string;
  permissionSet: string;
  targetAccountId: string;
}
export interface PermissionSetDefinition { sessionHours: number; policies: string[]; inlinePolicy?: Record<string, unknown> }
export interface OrgForgeAccessResourcesStackProps extends cdk.StackProps {
  instanceArn: string;
  identityStoreId: string;
  permissionSets: Record<string, PermissionSetDefinition>;
  groups?: string[];
}

/** Reusable identity ownership only. Assignment stages cannot create sets. */
export class OrgForgeAccessResourcesStack extends cdk.Stack {
  readonly groupIds: Record<string, string> = {};
  readonly permissionSetArns: Record<string, string> = {};

  constructor(scope: Construct, id: string, props: OrgForgeAccessResourcesStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer() });
    for (const name of new Set(props.groups ?? [])) {
      const group = new identitystore.CfnGroup(this, accessId('Group', [name]), {
        identityStoreId: props.identityStoreId, displayName: name,
      });
      this.groupIds[name] = group.attrGroupId;
      new cdk.CfnOutput(this, groupOutputKey(name), { value: group.attrGroupId });
    }
    for (const [name, set] of Object.entries(props.permissionSets)) {
      const permissionSet = new sso.CfnPermissionSet(this, accessId('PermissionSet', [name]), {
        instanceArn: props.instanceArn, name, sessionDuration: `PT${set.sessionHours}H`, managedPolicies: set.policies.length ? set.policies : undefined,
        inlinePolicy: set.inlinePolicy,
      });
      this.permissionSetArns[name] = permissionSet.attrPermissionSetArn;
      new cdk.CfnOutput(this, permissionSetOutputKey(name), { value: permissionSet.attrPermissionSetArn });
    }
  }
}
