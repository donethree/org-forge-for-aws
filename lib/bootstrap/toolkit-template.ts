import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import { exactRoleAccount } from '../config/iam-role.js';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import type { CfnTemplate } from '../inventory/types.js';

export interface ToolkitSpec {
  installationId: string; accountId: string; region: string; stackName: string; qualifier: string;
  trustedRoleArns: string[]; trustedRolePatterns?: string[]; executionPolicyArns: string[];
  boundaryArn?: string; roleNamePrefix?: string; active: boolean;
  projectProfile?: { kind: 'source' | 'member'; projectKey: string; authorizationRevision: string; sourceAccountId: string; sourceArtifactBucketPattern: string };
}
const specSchema = z.object({ installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/), accountId: z.string().regex(/^\d{12}$/),
  region: z.string().refine((r) => SUPPORTED_REGIONS.has(r)), stackName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,127}$/),
  qualifier: z.string().regex(/^[a-z][a-z0-9]{0,9}$/), trustedRoleArns: z.array(z.string().refine((r) => !!exactRoleAccount(r))),
  trustedRolePatterns: z.array(z.string().regex(/^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+\*$/)).optional(),
  executionPolicyArns: z.array(z.string().regex(/^arn:aws:iam::(?:aws|\d{12}):policy\/[A-Za-z0-9+=,.@_/-]+$/)).min(1),
  boundaryArn: z.string().regex(/^arn:aws:iam::\d{12}:policy\/[A-Za-z0-9+=,.@_/-]+$/).optional(),
  roleNamePrefix: z.string().regex(/^[A-Za-z0-9+=,.@_-]+$/).optional(), active: z.boolean(),
  projectProfile: z.object({ kind: z.enum(['source', 'member']), projectKey: z.string().regex(/^[a-z][a-z0-9-]*$/), authorizationRevision: z.string().regex(/^[a-f0-9]{64}$/),
    sourceAccountId: z.string().regex(/^\d{12}$/), sourceArtifactBucketPattern: z.string().regex(/^arn:aws:s3:::ofp[a-f0-9]{12}-\*$/) }).strict().optional(),
}).strict();
export const toolkitRoleNames = (s: ToolkitSpec) => Object.fromEntries(Object.entries({
  FilePublishingRole: 'file-publishing-role', ImagePublishingRole: 'image-publishing-role', LookupRole: 'lookup-role',
  DeploymentActionRole: 'deploy-role', CloudFormationExecutionRole: 'cfn-exec-role',
}).map(([id, suffix]) => [id, `${s.roleNamePrefix ?? `cdk-${s.qualifier}`}-${suffix}-${s.accountId}-${s.region}`]));

export function renderToolkitTemplate(input: ToolkitSpec): CfnTemplate {
  const spec = specSchema.parse(input);
  if (!spec.trustedRoleArns.length && !spec.trustedRolePatterns?.length) throw new Error('toolkit trust needs explicit role identities');
  if (spec.boundaryArn && !spec.boundaryArn.startsWith(`arn:aws:iam::${spec.accountId}:policy/`)) throw new Error('toolkit boundary must belong to its own account');
  if (spec.executionPolicyArns.some((p) => !p.startsWith('arn:aws:iam::aws:policy/') && !p.startsWith(`arn:aws:iam::${spec.accountId}:policy/`))) throw new Error('toolkit execution policy must belong to its own account or AWS');
  const profile = spec.projectProfile;
  if (profile?.kind === 'source') {
    const token = /ofp([a-f0-9]{12})-/.exec(profile.sourceArtifactBucketPattern)![1];
    const prefix = `arn:aws:iam::${spec.accountId}:policy/OfD${token}-SourceExecution-`;
    if (profile.sourceAccountId !== spec.accountId || spec.boundaryArn !== `arn:aws:iam::${spec.accountId}:policy/OfD${token}-Boundary` ||
        spec.executionPolicyArns.some((arn) => !arn.startsWith(prefix) || !/^[1-9]\d*$/.test(arn.slice(prefix.length)))) throw new Error('project source toolkit requires its bounded protected execution policies and boundary');
  }
  const roles = toolkitRoleNames(spec);
  if (Object.values(roles).some((r) => r.length > 64)) throw new Error('toolkit role name exceeds IAM service limits');
  const replacements: Record<string, string> = { __ACCOUNT__: spec.accountId, __REGION__: spec.region, __QUALIFIER__: spec.qualifier,
    __BUCKET__: `cdk-${spec.qualifier}-assets-${spec.accountId}-${spec.region}`, __REPOSITORY__: `cdk-${spec.qualifier}-container-assets-${spec.accountId}-${spec.region}`,
    __FILE_ROLE__: roles.FilePublishingRole, __IMAGE_ROLE__: roles.ImagePublishingRole, __LOOKUP_ROLE__: roles.LookupRole,
    __DEPLOY_ROLE__: roles.DeploymentActionRole, __CFN_ROLE__: roles.CloudFormationExecutionRole };
  const source = parse(readFileSync(new URL('./templates/cdk-toolkit-v32.yaml', import.meta.url), 'utf8')) as CfnTemplate;
  const replace = (value: any): any => typeof value === 'string' ? value.replace(/__[A-Z_]+__/g, (key) => {
    if (!replacements[key]) throw new Error(`unresolved toolkit template placeholder: ${key}`); return replacements[key];
  }) : Array.isArray(value) ? value.map(replace) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replace(v)])) : value;
  const template = replace(source) as CfnTemplate;
  template.Metadata = { OrgForgeToolkit: { version: 1, bootstrapVersion: 32, variant: 'Org-forge: native scoped bootstrap v1',
    installationId: spec.installationId, accountId: spec.accountId, region: spec.region, qualifier: spec.qualifier,
    ...(profile ? { projectKey: profile.projectKey, kind: profile.kind, sourceAccountId: profile.sourceAccountId } : {}) } };
  const statements: unknown[] = [];
  for (const [values, condition] of [[spec.trustedRoleArns, 'ArnEquals'], [spec.trustedRolePatterns ?? [], 'ArnLike']] as const) {
    const accounts = [...new Set(values.map((v) => v.split(':')[4]))].sort();
    for (const account of accounts) statements.push({ Effect: 'Allow', Action: ['sts:AssumeRole', 'sts:TagSession'], Principal: { AWS: `arn:aws:iam::${account}:root` },
      Condition: { [condition]: { 'aws:PrincipalArn': values.filter((v) => v.split(':')[4] === account) }, Null: { 'sts:ExternalId': 'true' } } });
  }
  for (const [id, resource] of Object.entries(template.Resources)) {
    resource.DeletionPolicy = 'Retain'; resource.UpdateReplacePolicy = 'Retain';
    if (resource.Type !== 'AWS::IAM::Role') continue;
    const p = resource.Properties!;
    p.Tags = [...(p.Tags as unknown[] ?? []), { Key: 'org-forge:installation', Value: spec.installationId }];
    if (profile) (p.Tags as unknown[]).push({ Key: 'org-forge:project', Value: profile.projectKey },
      { Key: 'org-forge:authorization-revision', Value: profile.authorizationRevision },
      { Key: 'org-forge:toolkit-role', Value: ({ FilePublishingRole: 'file', ImagePublishingRole: 'image', LookupRole: 'lookup', DeploymentActionRole: 'deploy', CloudFormationExecutionRole: 'cfn-exec' } as Record<string, string>)[id] });
    if (id !== 'CloudFormationExecutionRole') p.AssumeRolePolicyDocument = { Version: '2012-10-17', Statement: statements };
    else p.ManagedPolicyArns = [...spec.executionPolicyArns];
    if (spec.boundaryArn) p.PermissionsBoundary = spec.boundaryArn;
    if (!spec.active) {
      p.AssumeRolePolicyDocument = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: 'sts:AssumeRole', Principal: '*' }] };
      p.ManagedPolicyArns = []; p.Policies = [{ PolicyName: 'inactive', PolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: '*', Resource: '*' }] } }];
    }
  }
  if (profile?.kind === 'member' && spec.active) {
    const deploy = template.Resources.DeploymentActionRole.Properties!;
    (deploy.Policies as any[]).push({ PolicyName: 'ProjectSourceArtifacts', PolicyDocument: { Version: '2012-10-17', Statement: [
      { Effect: 'Allow', Action: ['s3:GetObject*', 's3:GetBucketLocation', 's3:ListBucket'], Resource: [profile.sourceArtifactBucketPattern] },
      { Effect: 'Allow', Action: ['kms:Decrypt', 'kms:DescribeKey'], Resource: `arn:aws:kms:*:${profile.sourceAccountId}:key/*`, Condition: { StringEquals: {
        'aws:ResourceTag/org-forge:installation': spec.installationId, 'aws:ResourceTag/org-forge:project': profile.projectKey } } },
    ] } });
  }
  if (profile?.kind === 'member') {
    // Disabling delivery credentials must not decommission already-running
    // project Lambda functions whose retained image is in this asset store.
    template.Resources.ContainerAssetsRepository.Properties!.RepositoryPolicyText = { Version: '2012-10-17', Statement: [
      { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: ['ecr:BatchGetImage', 'ecr:GetDownloadUrlForLayer'], Condition: {
        StringEquals: { 'aws:SourceAccount': spec.accountId }, ArnLike: { 'aws:SourceArn': `arn:aws:lambda:${spec.region}:${spec.accountId}:function:*` } } },
    ] };
  }
  if (!spec.active) for (const resource of Object.values(template.Resources).filter((r) => r.Type === 'AWS::IAM::Policy')) {
    resource.Properties!.PolicyDocument = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: '*', Resource: '*' }] };
  }
  if (Buffer.byteLength(JSON.stringify(template)) > 51_200) throw new Error('toolkit template exceeds native direct-body capacity');
  return template;
}
