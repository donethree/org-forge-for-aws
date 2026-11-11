import { RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { parseDeliveryContract } from './contract.js';
import { deliveryNames } from './names.js';
import { memberAuthorTrust } from './permissions.js';
import type { ProjectDeliveryContract } from './types.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface ProjectAuthorBridgeStackProps extends StackProps { contract: ProjectDeliveryContract; envKey: string; identityCenterEnabled: boolean }
export class ProjectAuthorBridgeStack extends Stack {
  constructor(scope: Construct, id: string, props: ProjectAuthorBridgeStackProps) {
    const c = parseDeliveryContract(props.contract); const member = c.members[props.envKey];
    const trust = memberAuthorTrust({ contract: c, envKey: props.envKey, identityCenterEnabled: props.identityCenterEnabled });
    const n = deliveryNames(c.installationId, c.projectKey);
    const stackName = `${n.stackPrefix}AuthorBridge`;
    if (props.env?.account !== undefined && props.env.account !== member.accountId || props.env?.region !== undefined && props.env.region !== c.source.homeRegion ||
        props.stackName !== undefined && props.stackName !== stackName) throw new Error('author bridge environment/native identity mismatch');
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer(),
      stackName, env: { account: member.accountId, region: c.source.homeRegion } });
    Tags.of(this).add('org-forge:installation', c.installationId); Tags.of(this).add('org-forge:project', c.projectKey);
    const bridge = new iam.Role(this, 'AuthorBridge', { roleName: n.authorBridgeRoleName, assumedBy: new iam.AccountPrincipal(member.accountId) });
    const role = bridge.node.defaultChild as iam.CfnRole;
    role.assumeRolePolicyDocument = trust.toJSON();
    bridge.applyRemovalPolicy(RemovalPolicy.RETAIN);
    bridge.addToPolicy(new iam.PolicyStatement({ effect: c.state === 'inactive' ? iam.Effect.DENY : iam.Effect.ALLOW,
      actions: ['sts:AssumeRole'], resources: [`arn:aws:iam::${c.source.accountId}:role/${n.authorRoleName}`,
        `arn:aws:iam::${c.source.accountId}:role/${n.sourceDeploymentRoleName}`] }));
  }
}
