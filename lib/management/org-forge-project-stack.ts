import * as cdk from 'aws-cdk-lib';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import type { ProjectConfig } from '../config/schema.js';

export interface OrgForgeProjectStackProps extends cdk.StackProps {
  project: ProjectConfig;
  applicationsOuId: string;
}

const sanitize = (name: string) =>
  name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Project OU plus one retained, serialized account per enabled environment. */
export class OrgForgeProjectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeProjectStackProps) {
    super(scope, id, props);
    const title = props.project.key.charAt(0).toUpperCase() + props.project.key.slice(1);
    const ou = new org.CfnOrganizationalUnit(this, `${sanitize(title)}OU`, {
      name: title,
      parentId: props.applicationsOuId,
    });
    const envs = [
      ...(props.project.environments.beta?.enabled ? [{ key: 'Beta', ...props.project.environments.beta }] : []),
      ...(props.project.environments.prod?.enabled ? [{ key: 'Prod', ...props.project.environments.prod }] : []),
      ...(props.project.environments.sandbox ?? [])
        .filter((s) => s.enabled)
        .map((s) => ({ key: `Sandbox${sanitize(s.name)}`, ...s })),
    ];
    let previous: org.CfnAccount | undefined;
    for (const env of envs) {
      const created = new org.CfnAccount(this, `${env.key}Account`, {
        accountName: env.accountName,
        email: env.email,
        parentIds: [ou.ref],
      });
      if (previous) created.addResourceDependency(previous);
      previous = created;
      created.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
      new cdk.CfnOutput(this, `${env.key}AccountId`, { value: created.attrAccountId });
    }
  }
}
