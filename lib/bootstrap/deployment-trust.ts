import { parseInventoryManifest, type CfnTemplate } from '../inventory/types.js';

export function deploymentRole(template: CfnTemplate) {
  const matches = Object.values(template.Resources ?? {}).filter((r) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeDeploymentRole');
  if (matches.length !== 1 || !matches[0].Properties) throw new Error('expected exactly one OrgForgeDeploymentRole trust: recovery: inspect the native template');
  return matches[0].Properties;
}

function trustIdentity(template: CfnTemplate) {
  const manifest = parseInventoryManifest(template.Metadata?.OrgForgeInventory);
  const infra = manifest.accounts['foundation/org-infra']?.accountId;
  if (!infra || !/^\d{12}$/.test(infra)) throw new Error('native org-infra identity required to validate deployment trust');
  return { management: manifest.installation.managementAccountId, infra };
}

function principalString(value: unknown, management: string, partition: string): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 1) return principalString(value[0], management, partition);
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (Object.keys(object).length === 1 && object.Ref === 'AWS::AccountId') return management;
    if (Object.keys(object).length === 1 && object.Ref === 'AWS::Partition') return partition;
    const join = object['Fn::Join'];
    if (Object.keys(object).length === 1 && Array.isArray(join) && join[0] === '' && Array.isArray(join[1])) {
      return join[1].map((part) => principalString(part, management, partition)).join('');
    }
  }
  throw new Error('unexpected deployment trust principal expression');
}

/** Accept only canonical bootstrap-root or exact account/PrincipalArn trust. */
function validatedTrust(template: CfnTemplate, expectedRoleArn?: string) {
  const { management, infra } = trustIdentity(template);
  const document = deploymentRole(template).AssumeRolePolicyDocument as any;
  const statements = document?.Statement;
  if (!Array.isArray(statements) || statements.length !== 1) throw new Error('unexpected deployment trust statements');
  const statement = statements[0];
  const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
  if (statement.Effect !== 'Allow' || actions.length !== 1 || actions[0] !== 'sts:AssumeRole' || statement.NotAction || statement.NotPrincipal ||
      !statement.Principal || Object.keys(statement.Principal).length !== 1 || !('AWS' in statement.Principal)) {
    throw new Error('unexpected deployment trust action or principal');
  }
  const partition = expectedRoleArn?.split(':')[1] ?? 'aws';
  const roleArn = `arn:${partition}:iam::${infra}:role/OrgForgeDeployBuildRole`;
  if (expectedRoleArn !== undefined && expectedRoleArn !== roleArn) throw new Error('deployment build role does not match native org-infra identity or role name');
  const principal = principalString(statement.Principal.AWS, management, partition);
  const condition = statement.Condition?.StringEquals?.['aws:PrincipalArn'];
  const exact = condition === roleArn || (Array.isArray(condition) && condition.length === 1 && condition[0] === roleArn);
  const bootstrap = principal === `arn:${partition}:iam::${management}:root` && condition === undefined;
  const narrowed = principal === `arn:${partition}:iam::${infra}:root` && exact;
  if (!bootstrap && !narrowed) throw new Error('unexpected or foreign deployment trust principal');
  // Another PrincipalArn operator could contradict or weaken the intended fence.
  if (Object.entries(statement.Condition ?? {}).some(([operator, values]) => operator !== 'StringEquals' &&
      Object.keys(values as object).includes('aws:PrincipalArn'))) throw new Error('unexpected deployment principal condition');
  return { document, statement, roleArn, infra, partition, narrowed };
}

export function preserveDeploymentTrust(fresh: CfnTemplate, existing: CfnTemplate): CfnTemplate {
  const trust = validatedTrust(existing);
  const result = structuredClone(fresh);
  deploymentRole(result).AssumeRolePolicyDocument = structuredClone(trust.document);
  return result;
}

export function buildDeploymentTrustTemplate(templateJson: string, codeBuildRoleArn: string): string {
  const template = JSON.parse(templateJson) as CfnTemplate;
  const trust = validatedTrust(template, codeBuildRoleArn);
  trust.statement.Principal = { AWS: `arn:${trust.partition}:iam::${trust.infra}:root` };
  trust.statement.Condition = { ...trust.statement.Condition, StringEquals: {
    ...trust.statement.Condition?.StringEquals, 'aws:PrincipalArn': trust.roleArn,
  } };
  return JSON.stringify(template);
}

/** Outputs were read live alongside this template; do not persist this projection. */
export function withNativeTrustBinding(template: CfnTemplate, orgInfraAccountId: string): CfnTemplate {
  const manifest = parseInventoryManifest(template.Metadata?.OrgForgeInventory);
  const identity = manifest.accounts['foundation/org-infra'];
  if (!identity || !/^\d{12}$/.test(orgInfraAccountId) || identity.accountId && identity.accountId !== orgInfraAccountId) {
    throw new Error('native org-infra output disagrees with deployment trust identity');
  }
  identity.accountId = orgInfraAccountId;
  return { ...template, Metadata: { ...template.Metadata, OrgForgeInventory: manifest } };
}
