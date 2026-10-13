import * as cdk from 'aws-cdk-lib';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export interface CentralDomainStackProps extends cdk.StackProps {
  parentDomains: string[];
}

export const CENTRAL_DOMAIN_STACK = 'CentralDomainStack';

const stableId = (value: string) =>
  value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Output key for a parent zone ID (lets operators wire registrar NS by hand). */
export function parentZoneOutputKey(domain: string): string {
  return `ParentZone${stableId(domain)}Id`;
}

/**
 * Opt-in bare parent public zones. No delegations, no records: project DNS
 * lives in project accounts under project CDK. Deployed only when
 * `dns.createHostedZone` is true.
 */
export class CentralDomainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CentralDomainStackProps) {
    super(scope, id, props);
    for (const domain of props.parentDomains) {
      const zone = new route53.PublicHostedZone(this, `ParentZone${stableId(domain)}`, { zoneName: domain });
      (zone.node.defaultChild as route53.CfnHostedZone).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, parentZoneOutputKey(domain), { value: zone.hostedZoneId });
    }
  }
}
