import * as cdk from 'aws-cdk-lib';
import * as org from 'aws-cdk-lib/aws-organizations';
import { Construct } from 'constructs';
import type { ProjectConfig } from '../config/schema.js';
import { managementSynthesizer } from './management-synthesizer.js';

export interface OrgForgeProjectStackProps extends cdk.StackProps {
  project: ProjectConfig;
  applicationsOuId: string;
}

const titleCase = (name: string) =>
  name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');

/** Deterministic management stack name for a project key. */
export function projectStackName(key: string): string {
  return `OrgForgeProject${titleCase(key)}Stack`;
}

/** Output key for an env account ID (sandbox keyed by sandbox name). */
export function envOutputKey(env: 'beta' | 'prod' | 'sandbox', sandboxName?: string): string {
  if (env === 'sandbox') return `Sandbox${titleCase(sandboxName ?? '')}AccountId`;
  return `${env.charAt(0).toUpperCase() + env.slice(1)}AccountId`;
}

/** Project OU plus one retained, serialized account per enabled environment. */
export class OrgForgeProjectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: OrgForgeProjectStackProps) {
    super(scope, id, {
      synthesizer: managementSynthesizer(),
      ...props,
    });
    const title = props.project.key.charAt(0).toUpperCase() + props.project.key.slice(1);
    const ou = new org.CfnOrganizationalUnit(this, `${titleCase(title)}OU`, {
      name: title,
      parentId: props.applicationsOuId,
    });
    const envs = [
      ...(props.project.environments.beta?.enabled ? [{ key: 'Beta', ...props.project.environments.beta }] : []),
      ...(props.project.environments.prod?.enabled ? [{ key: 'Prod', ...props.project.environments.prod }] : []),
      ...(props.project.environments.sandbox ?? [])
        .filter((s) => s.enabled)
        .map((s) => ({ key: `Sandbox${titleCase(s.name)}`, ...s })),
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
