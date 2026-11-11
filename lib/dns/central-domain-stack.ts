import * as cdk from 'aws-cdk-lib';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';
import { boundedName } from '../config/names.js';
import { canonicalDomain } from '../config/schema.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export interface CentralDomainStackProps extends cdk.StackProps {
  parentDomains: string[];
}

export const CENTRAL_DOMAIN_STACK = 'CentralDomainStack';

/** Zone ID is for API references, not registrar nameserver configuration. */
export function parentZoneOutputKey(domain: string): string {
  return boundedName('ParentZoneId', [canonicalDomain(domain)], 255, 'logical');
}
export function parentZoneNameserversOutputKey(domain: string): string {
  return boundedName('ParentZoneNameservers', [canonicalDomain(domain)], 255, 'logical');
}

/**
 * Opt-in bare parent public zones. No delegations, no records: project DNS
 * lives in project accounts under project CDK. Deployed only when
 * `dns.createHostedZone` is true.
 */
export class CentralDomainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CentralDomainStackProps) {
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer() });
    const domains = props.parentDomains.map(canonicalDomain);
    if (new Set(domains).size !== domains.length) throw new Error('duplicate canonical DNS domain');
    for (const domain of domains) {
      const zone = new route53.PublicHostedZone(this, boundedName('ParentZone', [domain], 200, 'logical'), { zoneName: domain });
      (zone.node.defaultChild as route53.CfnHostedZone).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, parentZoneOutputKey(domain), { value: zone.hostedZoneId });
      new cdk.CfnOutput(this, parentZoneNameserversOutputKey(domain), { value: cdk.Fn.join(',', zone.hostedZoneNameServers!) });
    }
  }
}
