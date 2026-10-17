import * as cdk from 'aws-cdk-lib';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import { foundationEmail, type OrganizationConfig } from '../config/schema.js';
import { managementSynthesizer } from './management-synthesizer.js';

export interface OrgForgeFoundationStackProps extends cdk.StackProps {
  config: OrganizationConfig;
  infrastructureOuId: string;
}

/** Shared-service accounts (dns, images) when enabled. Native accounts, retained, serialized. */
export class OrgForgeFoundationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeFoundationStackProps) {
    super(scope, id, {
      synthesizer: managementSynthesizer(),
      ...props,
    });
    const enabled = [
      ...(props.config.foundation.dns.enabled ? [{ key: 'Dns', name: props.config.foundation.dns.accountName }] : []),
      ...(props.config.foundation.images.enabled ? [{ key: 'Images', name: props.config.foundation.images.accountName }] : []),
    ];
    let previous: org.CfnAccount | undefined;
    for (const account of enabled) {
      const created = new org.CfnAccount(this, `${account.key}Account`, {
        accountName: account.name,
        email: foundationEmail(props.config.accountEmail, account.name),
        parentIds: [props.infrastructureOuId],
      });
      if (previous) created.addResourceDependency(previous);
      previous = created;
      created.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, `${account.key}AccountId`, { value: created.attrAccountId });
    }
  }
}
