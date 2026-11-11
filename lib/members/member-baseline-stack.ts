import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface MemberBaselineStackProps extends cdk.StackProps {
  orgInfraAccountId: string;
  initializationMode: 'foundation';
}

/** Platform-only member access; external project delivery gets separate scoped foundations. */
export class MemberBaselineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MemberBaselineStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer() });
    if (!/^\d{12}$/.test(props.orgInfraAccountId) || !/^\d{12}$/.test(props.env?.account ?? '')) {
      throw new Error('member foundations require concrete 12-digit org-infra and target account IDs');
    }
    if (props.initializationMode !== 'foundation') throw new Error('explicit foundation initialization mode is required; project initialization is unsupported');
    if (this.node.tryGetContext('projectKey')) throw new Error('project context is not supported by the platform foundation');
    const deploy = new iam.Role(this, 'OrgForgeMemberDeployRole', {
      roleName: 'OrgForgeMemberDeployRole',
      assumedBy: new iam.AccountPrincipal(props.orgInfraAccountId).withConditions({
        StringEquals: { 'aws:PrincipalArn': [`arn:aws:iam::${props.orgInfraAccountId}:role/OrgForgeDeployBuildRole`] },
      }),
      description: 'Assumed only by organization automation for platform foundations',
    });
    deploy.addToPolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: ['*'],
      conditions: { StringEquals: { 'iam:PassedToService': 'cloudformation.amazonaws.com' } } }));
    deploy.addToPolicy(new iam.PolicyStatement({ actions: ['sts:AssumeRole', 'sts:TagSession'],
      resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-*`] }));
    deploy.addToPolicy(new iam.PolicyStatement({ actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [`arn:${this.partition}:ssm:*:${this.account}:parameter/cdk-bootstrap/hnb659fds/version`] }));
    new cdk.CfnOutput(this, 'OrgForgeMemberDeployRoleArn', { value: deploy.roleArn, exportName: 'OrgForge-MemberDeployRoleArn' });
  }
}
