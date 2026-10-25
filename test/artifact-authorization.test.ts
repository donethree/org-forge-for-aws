import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack } from '../lib/infrastructure/organization-pipeline-stack.js';
import { OrgForgeProjectPipelineStack, projectArtifactBucketName } from '../lib/infrastructure/project-pipeline-stack.js';
import { SourceInfrastructureStack } from '../lib/source/source-infrastructure-stack.js';
import { AppReposStack } from '../lib/source/app-repos-stack.js';
import type { ProjectConfig } from '../lib/config/schema.js';

const INFRA = '222222222222';
const SOURCE = '333333333333';
const region = 'us-west-2';
const orgBucket = 'org-forge-artifacts-example-org-49f9d5d5a85b';
const orgRole = `arn:aws:iam::${SOURCE}:role/OrgForgeGitReadRole`;
function resolve(value: any): any {
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    if (value.Ref === 'AWS::Partition') return 'aws';
    if (value['Fn::Join']) return value['Fn::Join'][1].map(resolve).join(value['Fn::Join'][0]);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]));
  }
  return value;
}
const list = (value: any): any[] => Array.isArray(value) ? value : [value];
function identityAllows(statement: any, keyArn: string, aliases: string[]) {
  const pattern = list(statement.Resource)[0];
  const matchesResource = keyArn.startsWith(pattern.slice(0, -1)) && pattern.endsWith('key/*');
  const accepted = statement.Condition?.['ForAnyValue:StringEquals']?.['kms:ResourceAliases'];
  return statement.Effect === 'Allow' && matchesResource && Array.isArray(accepted) && aliases.some((a) => accepted.includes(a));
}
function sourceKeyAllows(statement: any, callerAccount: string, callerRoleArn: string) {
  return statement.Effect === 'Allow' && list(statement.Principal.AWS).includes(`arn:aws:iam::${callerAccount}:root`) &&
    statement.Condition?.StringEquals?.['aws:PrincipalArn'] === callerRoleArn;
}
function fixture() {
  const app = new App();
  const org = new OrganizationPipelineStack(app, 'Organization', { gitReadRoleArn: orgRole,
    repositoryArn: `arn:aws:codecommit:${region}:${SOURCE}:organization`, sourceAccountId: SOURCE,
    organizationName: 'example-org', artifactBucketName: orgBucket, env: { account: INFRA, region } });
  const source = new SourceInfrastructureStack(app, 'Source', { organizationName: 'example-org', orgInfraAccountId: INFRA,
    orgInfraEventBusArn: `arn:aws:events:${region}:${INFRA}:event-bus/org-forge-org-bus`,
    artifactBucketArn: `arn:aws:s3:::${orgBucket}`, orgInfraRegion: region, env: { account: SOURCE, region } });
  const repos = new AppReposStack(app, 'Repos', { organizationName: 'example-org', orgInfraAccountId: INFRA, orgInfraRegion: region,
    projects: [{ key: 'payments', repository: 'payments' }, { key: 'analytics', repository: 'analytics' }],
    orgInfraEventBusArn: `arn:aws:events:${region}:${INFRA}:event-bus/org-forge-org-bus`, env: { account: SOURCE, region } });
  const project = new OrgForgeProjectPipelineStack(app, 'Payments', {
    project: { key: 'payments', repository: 'payments', environments: { beta: { accountName: 'payments-beta', enabled: true, email: 'beta@example.com' } },
      pipeline: { requireProductionApproval: false } } as ProjectConfig,
    homeRegion: region, accountIds: { beta: '666666666666' }, imagesAccountId: '',
    artifactBucketName: projectArtifactBucketName('example-org', 'payments'), appRepositoryName: 'payments',
    appRepositoryArn: `arn:aws:codecommit:${region}:${SOURCE}:payments`, sourceAccountId: SOURCE,
    appGitReadRoleArn: `arn:aws:iam::${SOURCE}:role/AppGitReadRolePayments`, env: { account: INFRA, region },
  });
  return { org: resolve(Template.fromStack(org).toJSON()), source: resolve(Template.fromStack(source).toJSON()),
    repos: resolve(Template.fromStack(repos).toJSON()), project: resolve(Template.fromStack(project).toJSON()) };
}

test('full-key-ARN requests with no RequestAlias use only the exact resource alias in the source identity policy', () => {
  const f = fixture();
  const sourcePolicies = Object.values(f.source.Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy') as any[];
  const orgGrant = sourcePolicies.flatMap((p) => p.Properties.PolicyDocument.Statement).find((s: any) => list(s.Action).includes('kms:Decrypt'));
  const keyArn = `arn:aws:kms:${region}:${INFRA}:key/12345678-1234-1234-1234-123456789012`;
  expect(identityAllows(orgGrant, keyArn, [`alias/${orgBucket}`, 'alias/also-present'])).toBe(true);
  expect(identityAllows(orgGrant, keyArn, ['alias/org-forge-artifacts-other-org'])).toBe(false);
  expect(identityAllows(orgGrant, keyArn.replace(region, 'eu-west-1'), [`alias/${orgBucket}`])).toBe(false);
  expect(identityAllows(orgGrant, keyArn.replace(INFRA, SOURCE), [`alias/${orgBucket}`])).toBe(false);
  const roles = f.repos.Resources;
  const paymentsId = Object.keys(roles).find((id) => roles[id].Properties?.RoleName === 'AppGitReadRolePayments794376618c84')!;
  const policies = Object.values(roles).filter((r: any) => r.Type === 'AWS::IAM::Policy' && r.Properties.Roles.some((ref: any) => ref.Ref === paymentsId)) as any[];
  const projectGrant = policies.flatMap((p) => p.Properties.PolicyDocument.Statement).find((s: any) => list(s.Action).includes('kms:Decrypt'));
  expect(identityAllows(projectGrant, keyArn, ['alias/org-forge-artifacts-example-org-payments-b0df734569ce'])).toBe(true);
  expect(identityAllows(projectGrant, keyArn, ['alias/org-forge-artifacts-example-org-analytics'])).toBe(false);
  expect(JSON.stringify([orgGrant, projectGrant])).not.toContain('kms:RequestAlias');
});

test('key-side admission uses an existing source account with exact role conditions while artifact stores keep key ARNs', () => {
  const f = fixture();
  for (const [template, role, sid, alias] of [
    [f.org, orgRole, 'AllowSourceAccountReadRole', `alias/${orgBucket}`],
    [f.project, `arn:aws:iam::${SOURCE}:role/AppGitReadRolePayments`, 'AllowAppReadRole', 'alias/org-forge-artifacts-example-org-payments-b0df734569ce'],
  ] as const) {
    const [keyId, key] = Object.entries(template.Resources).find(([, r]: any) => r.Type === 'AWS::KMS::Key')! as [string, any];
    const admission = key.Properties.KeyPolicy.Statement.find((s: any) => s.Sid === sid);
    expect(admission.Principal.AWS).toBe(`arn:aws:iam::${SOURCE}:root`);
    expect(admission.Condition).toEqual({ StringEquals: { 'aws:PrincipalArn': role } });
    expect(sourceKeyAllows(admission, SOURCE, role)).toBe(true);
    expect(sourceKeyAllows(admission, SOURCE, `arn:aws:iam::${SOURCE}:role/OtherSourceRole`)).toBe(false);
    expect(sourceKeyAllows(admission, '999999999999', role)).toBe(false);
    expect(key.Properties.EnableKeyRotation).toBe(true);
    expect(key.DeletionPolicy).toBe('Retain');
    const aliases = Object.values(template.Resources).filter((r: any) => r.Type === 'AWS::KMS::Alias') as any[];
    expect(aliases.some((a) => a.Properties.AliasName === alias)).toBe(true);
    const pipeline = Object.values(template.Resources).find((r: any) => r.Type === 'AWS::CodePipeline::Pipeline') as any;
    expect(pipeline.Properties.ArtifactStore.EncryptionKey.Id).toEqual({ 'Fn::GetAtt': [keyId, 'Arn'] });
  }
});
