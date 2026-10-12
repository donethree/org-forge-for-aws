import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export interface ProjectChildZoneStackProps extends cdk.StackProps {
  zoneName: string;
  parentHostedZoneId: string;
  delegationRoleArn: string;
}

/** Project-owned child zone with a retained cross-account NS delegation. */
export class ProjectChildZoneStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProjectChildZoneStackProps) {
    super(scope, id, props);
    const child = new route53.PublicHostedZone(this, 'ChildZone', { zoneName: props.zoneName });
    (child.node.defaultChild as route53.CfnHostedZone).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    new route53.CrossAccountZoneDelegationRecord(this, 'ChildDelegation', {
      delegatedZone: child,
      parentHostedZoneId: props.parentHostedZoneId,
      delegationRole: iam.Role.fromRoleArn(this, 'DelegationRole', props.delegationRoleArn),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
  }
}
