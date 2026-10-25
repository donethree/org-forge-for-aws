import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { reconcileTargets, deleteAssignmentStack } from '../lib/pipeline/reconcile-targets.js';
import type { DeploymentTarget, DeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { OrgForgeProjectPipelineStack } from '../lib/infrastructure/project-pipeline-stack.js';
import { AppReposStack } from '../lib/source/app-repos-stack.js';
import { ImagesStack } from '../lib/images/images-stack.js';
import type { ProjectConfig } from '../lib/config/schema.js';

function target(stackName: string, purpose: DeploymentTarget['purpose'], action: DeploymentTarget['action'] = 'deploy'): DeploymentTarget {
  const kind = stackName === 'OrgForgeAccessAssignmentsStack' ? 'management' : 'member';
  const accountId = kind === 'management' ? '111111111111' : '222222222222';
  return { key: `${kind}/${accountId}/us-west-2/${stackName}`, kind, accountId, region: 'us-west-2', stackName, purpose, action };
}
function manifest(...targets: DeploymentTarget[]): DeploymentManifest {
  return { installationId: 'org-forge:111111111111:o-example', identityWork: 'none', targets };
}
function template(stack: any): CfnTemplate {
  const json = Template.fromStack(stack).toJSON(); return { ...json, Resources: json.Resources };
}
function app() { return new App({ context: { '@aws-cdk/core:versionReporting': false } }); }

test('identity off preserves reusable ownership byte-for-byte and deletes/waits only assignment-only stacks', async () => {
  const owned = target('OrgForgeAccessStack', 'identity-resources', 'preserve');
  const assignments = target('OrgForgeAccessAssignmentsStack', 'assignments', 'delete');
  const member = target('OrgForgeAccessMemberAssignmentsStack', 'assignments', 'delete');
  const previous: CfnTemplate = { Resources: { Group: { Type: 'AWS::IdentityStore::Group' }, Set: { Type: 'AWS::SSO::PermissionSet' } } };
  const result = reconcileTargets({ manifest: manifest(owned, assignments, member), previousTemplates: { [owned.key]: previous }, freshTemplates: {} });
  expect(result.find((r) => r.target.key === owned.key)?.template).toEqual(previous);
  const calls: string[] = [];
  const deps = { async delete(name: string) { calls.push(`delete:${name}`); }, async waitDeleted(name: string) { calls.push(`wait:${name}`); } };
  await deleteAssignmentStack(deps, assignments); await deleteAssignmentStack(deps, member);
  expect(calls).toEqual(['delete:OrgForgeAccessAssignmentsStack', 'wait:OrgForgeAccessAssignmentsStack',
    'delete:OrgForgeAccessMemberAssignmentsStack', 'wait:OrgForgeAccessMemberAssignmentsStack']);
  await expect(deleteAssignmentStack(deps, { ...assignments, stackName: 'OrgForgeBootstrapStack', purpose: 'inventory' })).rejects.toThrow();
  expect(calls).toHaveLength(4);
});

test('dormant app pipeline retains all stages/artifacts but disables every non-source stage and automation role', () => {
  const previous = template(new OrgForgeProjectPipelineStack(app(), 'Pipeline', {
    project: { key: 'payments', repository: 'payments', environments: {
      beta: { enabled: true, accountName: 'payments-beta', email: 'beta@example.com' },
      prod: { enabled: true, accountName: 'payments-prod', email: 'prod@example.com', deployRegions: ['us-west-2', 'eu-west-1'] },
    }, pipeline: { requireProductionApproval: true } } as ProjectConfig,
    homeRegion: 'us-west-2', accountIds: { beta: '666666666666', prod: '777777777777' }, imagesAccountId: '555555555555',
    artifactBucketName: 'org-forge-artifacts-example-payments', appRepositoryName: 'payments',
    appRepositoryArn: 'arn:aws:codecommit:us-west-2:333333333333:payments', appGitReadRoleArn: 'arn:aws:iam::333333333333:role/AppGitReadRolePayments',
    sourceAccountId: '333333333333', env: { account: '222222222222', region: 'us-west-2' },
  }));
  const t = target('OrgForgeProjectPipelinePayments', 'pipeline', 'deactivate');
  const next = reconcileTargets({ manifest: manifest(t), previousTemplates: { [t.key]: previous }, freshTemplates: {} })[0].template!;
  const pipeline = Object.values(next.Resources).find((r) => r.Type === 'AWS::CodePipeline::Pipeline')!;
  expect((pipeline.Properties!.DisableInboundStageTransitions as any[]).map((s) => s.StageName)).toEqual(['deploy-beta-us-west-2-5159b603a8fc', 'Approval', 'deploy-prod-us-west-2-fc7591785720', 'deploy-prod-eu-west-1-07d2ea3631aa']);
  expect(pipeline.Properties!.Stages).toEqual(Object.values(previous.Resources).find((r) => r.Type === 'AWS::CodePipeline::Pipeline')!.Properties!.Stages);
  for (const [id, resource] of Object.entries(previous.Resources)) if (['AWS::KMS::Key', 'AWS::S3::Bucket'].includes(resource.Type)) expect(next.Resources[id]).toEqual(resource);
  for (const resource of Object.values(next.Resources)) {
    if (resource.Type === 'AWS::Events::Rule') expect(resource.Properties!.State).toBe('DISABLED');
    if (resource.Type === 'AWS::IAM::Role') expect(JSON.stringify(resource.Properties!.AssumeRolePolicyDocument)).toContain('Deny');
    if (resource.Type === 'AWS::IAM::Policy') expect(JSON.stringify(resource.Properties!.PolicyDocument)).not.toMatch(/"Allow"/);
  }
});

function repos(keys: string[]) {
  return template(new AppReposStack(app(), 'Repos', { projects: keys.map((key) => ({ key, repository: key })),
    orgInfraAccountId: '222222222222', orgInfraRegion: 'us-west-2', organizationName: 'example',
    orgInfraEventBusArn: 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge-org-bus' }));
}
test('removing one source project preserves its retained repo and denies its read role without disrupting active projects', () => {
  const old = repos(['payments', 'analytics']); const fresh = repos(['payments']);
  const t = target('AppReposStack', 'source');
  const next = reconcileTargets({ manifest: manifest(t), previousTemplates: { [t.key]: old }, freshTemplates: { [t.key]: fresh } })[0].template!;
  const retained = Object.values(next.Resources).filter((r) => r.Type === 'AWS::CodeCommit::Repository');
  expect(retained).toHaveLength(2);
  const dormantRole = Object.values(next.Resources).find((r) => r.Properties?.RoleName === 'AppGitReadRoleAnalytics39dd7b9352f9')!;
  expect(JSON.stringify(dormantRole.Properties!.AssumeRolePolicyDocument)).toContain('Deny');
  expect(next.Resources.PushRuleAnalytics84506bd0039b.Properties!.State).toBe('DISABLED');
  const activeId = Object.keys(fresh.Resources).find((id) => fresh.Resources[id].Properties?.RoleName === 'AppGitReadRolePayments794376618c84')!;
  expect(next.Resources[activeId]).toEqual(fresh.Resources[activeId]);
});

test('inactive ECR repos remain owned but lose obsolete repository grants', () => {
  const images = (keys: string[]) => template(new ImagesStack(app(), 'Images', { installationId: 'org-forge:111111111111:o-example',
    access: Object.fromEntries(keys.map((key) => [key, { buildRoleArns: [`arn:aws:iam::222222222222:role/${key}Build`],
      memberRoleArns: [`arn:aws:iam::${key === 'payments' ? '666666666666' : '777777777777'}:role/OrgForgeMemberDeployRole`], runtimeRoleArns: [] }])) }));
  const old = images(['payments', 'analytics']); const fresh = images(['payments']);
  const t = target('ImagesStack', 'images');
  const next = reconcileTargets({ manifest: manifest(t), previousTemplates: { [t.key]: old }, freshTemplates: { [t.key]: fresh } })[0].template!;
  expect(Object.values(next.Resources).filter((r) => r.Type === 'AWS::ECR::Repository')).toHaveLength(2);
  const dormant = Object.values(next.Resources).find((r) => r.Properties?.RepositoryName === 'org-forge/analytics-beb4ea28786d')!;
  expect(dormant.Properties!.RepositoryPolicyText).toBeUndefined();
});

test('inactive DNS ownership remains unchanged; never-created empty stacks are skipped and established stacks cannot be erased', () => {
  const dns = target('CentralDomainStack', 'dns', 'preserve');
  const zone: CfnTemplate = { Resources: { Zone: { Type: 'AWS::Route53::HostedZone', DeletionPolicy: 'Retain', Properties: { Name: 'example.com.' } } } };
  expect(reconcileTargets({ manifest: manifest(dns), previousTemplates: { [dns.key]: zone }, freshTemplates: {} })[0].template).toEqual(zone);
  const source = target('AppReposStack', 'source');
  expect(() => reconcileTargets({ manifest: manifest(source), previousTemplates: {}, freshTemplates: {} })).toThrow(/missing|synthes/i);
  expect(reconcileTargets({ manifest: manifest(source), previousTemplates: {}, freshTemplates: { [source.key]: { Resources: {} } } })[0].template).toBeUndefined();
  expect(() => reconcileTargets({ manifest: manifest(source), previousTemplates: { [source.key]: repos(['payments']) },
    freshTemplates: { [source.key]: { Resources: {} } } })).toThrow(/empty|erase|deactivat/i);
});
