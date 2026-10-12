import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { Construct } from 'constructs';

export interface DnsDelegation {
  zoneName: string;
  childAccountId: string;
  roleName: string;
}
export interface CentralDomainStackProps extends cdk.StackProps {
  parentDomains: string[];
  delegations?: DnsDelegation[];
  /** Exact child role ARNs keyed by zoneName; falls back to account trust when absent. */
  childRoleArns?: Record<string, string>;
  /** Top-level alias records (record must live in one of the parent domains). */
  aliases?: { recordName: string; targetDnsName: string }[];
}

export const CENTRAL_DOMAIN_STACK = 'CentralDomainStack';

const stableId = (value: string) =>
  value
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Output key for a parent zone ID (lets child deploys discover it). */
export function parentZoneOutputKey(domain: string): string {
  return `ParentZone${stableId(domain)}Id`;
}

/** Parent public zones plus per-env NS-delegation roles scoped to one FQDN each. */
export class CentralDomainStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: CentralDomainStackProps) {
    super(scope, id, props);
    const parents = new Map<string, route53.PublicHostedZone>();
    props.parentDomains.forEach((domain) => {
      const zone = new route53.PublicHostedZone(this, `ParentZone${stableId(domain)}`, { zoneName: domain });
      (zone.node.defaultChild as route53.CfnHostedZone).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      parents.set(domain, zone);
      new cdk.CfnOutput(this, parentZoneOutputKey(domain), { value: zone.hostedZoneId });
    });
    for (const delegation of props.delegations ?? []) {
      const parentDomain = [...parents.keys()].find((d) => delegation.zoneName === d || delegation.zoneName.endsWith(`.${d}`));
      if (!parentDomain) {
        throw new Error(`delegation ${delegation.zoneName} is not inside any parent domain`);
      }
      const exactArn = props.childRoleArns?.[delegation.zoneName];
      const role = new iam.Role(this, `DelegationRole${delegation.roleName}`, {
        roleName: delegation.roleName,
        // Exact child role when knowable; otherwise the whole child account
        // (TODO: narrow once the child deploy role ARN is discoverable here).
        assumedBy: exactArn ? new iam.ArnPrincipal(exactArn) : new iam.AccountPrincipal(delegation.childAccountId),
        description: `NS delegation for ${delegation.zoneName} only`,
      });
      parents.get(parentDomain)!.grantDelegation(role, { delegatedZoneNames: [delegation.zoneName] });
      new cdk.CfnOutput(this, `${delegation.roleName}Arn`, { value: role.roleArn });
    }
    for (const alias of props.aliases ?? []) {
      const parentDomain = [...parents.keys()].find((d) => alias.recordName === d || alias.recordName.endsWith(`.${d}`));
      if (!parentDomain) {
        throw new Error(`alias ${alias.recordName} is not inside any parent domain`);
      }
      if (alias.recordName === parentDomain) {
        throw new Error(`apex alias ${alias.recordName} needs an alias target (ALIAS record): CNAME is illegal at the apex — wire it in the application stack instead`);
      }
      const record = new route53.CnameRecord(this, `Alias${stableId(alias.recordName)}`, {
        zone: parents.get(parentDomain)!,
        recordName: alias.recordName,
        domainName: alias.targetDnsName,
      });
      (record.node.defaultChild as route53.CfnRecordSet).applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    }
  }
}
