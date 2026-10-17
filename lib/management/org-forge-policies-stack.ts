import * as cdk from 'aws-cdk-lib';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import { BASELINE_LEAVE_CLOSE_SCP, OUR_BASELINE_POLICY_NAME } from '../policies/scp-baseline.js';
import { managementSynthesizer } from './management-synthesizer.js';
import { GPU_INSTANCES_SCP, S3_ENCRYPTION_SCP } from '../policies/scp-content.js';

export interface OrgForgePoliciesStackProps extends cdk.StackProps {
  rootId: string;
  baselineStrategy: 'adopt' | 'create';
  baselinePolicyId?: string;
  scpGuardrails?: boolean;
  extraScps?: string[];
}

/** Baseline preventive guardrails. Create mode owns the policy; adopt mode records the AWS-managed one. */
export class OrgForgePoliciesStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgePoliciesStackProps) {
    super(scope, id, {
      synthesizer: managementSynthesizer(),
      ...props,
    });
    if (props.baselineStrategy === 'adopt') {
      if (!props.baselinePolicyId) {
        throw new Error('adopt mode requires baselinePolicyId (the adopted AWS-managed policy)');
      }
      new cdk.CfnOutput(this, 'AdoptedBaselinePolicyId', { value: props.baselinePolicyId });
      return;
    }
    new org.CfnPolicy(this, 'BaselineLeaveClose', {
      name: OUR_BASELINE_POLICY_NAME,
      description: 'Deny member-initiated organization leave and account self-close',
      type: 'SERVICE_CONTROL_POLICY',
      content: BASELINE_LEAVE_CLOSE_SCP,
      targetIds: [props.rootId],
    });
    if (props.scpGuardrails === false) return;
    if ((props.extraScps ?? []).includes('deny-unencrypted-s3-uploads')) new org.CfnPolicy(this, 'DenyUnencryptedS3', {
      name: 'OrgForgeDenyUnencryptedS3',
      description: 'Deny S3 uploads without server-side encryption',
      type: 'SERVICE_CONTROL_POLICY',
      content: S3_ENCRYPTION_SCP,
      targetIds: [props.rootId],
    });
    if ((props.extraScps ?? []).includes('deny-gpu-instances')) {
      new org.CfnPolicy(this, 'DenyGpuInstances', {
        name: 'OrgForgeDenyGpuInstances',
        description: 'Deny GPU instance launches (opt-in example guardrail)',
        type: 'SERVICE_CONTROL_POLICY',
        content: GPU_INSTANCES_SCP,
        targetIds: [props.rootId],
      });
    }
  }
}
