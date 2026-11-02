import type { ToolkitSpec } from '../bootstrap/toolkit-template.js';
import { deliveryAuthorizationDigest, parseDeliveryContract } from './contract.js';
import { deliveryNames } from './names.js';
import { sourceProjectStatements, type DeliveryActor } from './permissions.js';
import type { ProjectDeliveryContract } from './types.js';

/** Deterministic protected policy chunks; B4 creates these exact policy ARNs. */
export function projectExecutionPolicies(input: ProjectDeliveryContract): { name: string; arn: string; document: { Version: string; Statement: any[] } }[] {
  return projectActorPolicies(input, 'cfn-execution');
}

export function projectActorPolicies(input: ProjectDeliveryContract, actor: DeliveryActor): { name: string; arn: string; document: { Version: string; Statement: any[] } }[] {
  const c = parseDeliveryContract(input); const n = deliveryNames(c.installationId, c.projectKey);
  const groups: any[][] = []; let current: any[] = [];
  const document = (Statement: any[]) => ({ Version: '2012-10-17', Statement });
  for (const statement of sourceProjectStatements(c, actor).map((s) => s.toStatementJson())) {
    if (JSON.stringify(document([statement])).length > 6144) throw new Error('single project execution statement exceeds IAM managed-policy capacity');
    if (JSON.stringify(document([...current, statement])).length > 6144) { groups.push(current); current = []; }
    current.push(statement);
  }
  if (current.length) groups.push(current);
  if (groups.length > 10) throw new Error('project execution policies exceed IAM role attachment capacity');
  const base = actor === 'cfn-execution' ? n.executionPolicyName : `${n.protectedPrefix}${actor[0].toUpperCase()}${actor.slice(1)}Policy`;
  return groups.map((statements, i) => { const name = `${base}-${i + 1}`;
    return { name, arn: `arn:aws:iam::${c.source.accountId}:policy/${name}`, document: document(statements) }; });
}

export function projectToolkitSpecs(input: ProjectDeliveryContract): ToolkitSpec[] {
  const c = parseDeliveryContract(input); const n = deliveryNames(c.installationId, c.projectKey);
  const sourceRoles = [`arn:aws:iam::${c.source.accountId}:role/${n.authorRoleName}`, `arn:aws:iam::${c.source.accountId}:role/${n.initializerRoleName}`];
  const sourcePattern = `arn:aws:iam::${c.source.accountId}:role/${c.pipeline.stackPrefix}*`;
  const sourcePolicyArns = projectExecutionPolicies(c).map((p) => p.arn);
  const build = (accountId: string, region: string, kind: 'source' | 'member'): ToolkitSpec => ({
    installationId: c.installationId, accountId, region, stackName: c.bootstrap[c.source.homeRegion].stackName, qualifier: n.qualifier,
    active: c.state !== 'inactive', executionPolicyArns: kind === 'source' ? sourcePolicyArns : ['arn:aws:iam::aws:policy/AdministratorAccess'],
    ...(kind === 'source' ? { boundaryArn: c.boundaryArn } : {}),
    trustedRoleArns: [...new Set([`arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`, ...sourceRoles,
      ...(kind === 'source' ? Object.values(c.members).flatMap((m) => m.authorBridgeRoleArn ? [m.authorBridgeRoleArn] : []) : [])])].sort(),
    trustedRolePatterns: [sourcePattern], projectProfile: { kind, projectKey: c.projectKey,
      authorizationRevision: deliveryAuthorizationDigest(c), sourceAccountId: c.source.accountId,
      sourceArtifactBucketPattern: `arn:aws:s3:::${c.pipeline.stackPrefix.toLowerCase()}*` },
  });
  return [...c.source.regions.map((r) => build(c.source.accountId, r, 'source')),
    ...Object.values(c.members).flatMap((m) => m.regions.map((r) => build(m.accountId, r, 'member')))]
    .sort((a, b) => `${a.accountId}/${a.region}`.localeCompare(`${b.accountId}/${b.region}`));
}
