import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { AppReposStack, appGitReadRoleName } from '../lib/source/app-repos-stack.js';
import { OrgForgeProjectPipelineStack, projectBuildRoleName, projectBuildRoleArns } from '../lib/infrastructure/project-pipeline-stack.js';
import type { ProjectConfig } from '../lib/config/schema.js';

function project(overrides: Record<string, unknown> = {}): ProjectConfig {
  return {
    key: 'payments',
    repository: 'payments',
    environments: {
      beta: { accountName: 'payments-beta', enabled: true, email: 'aws+b@example.com' },
      prod: { accountName: 'payments-prod', enabled: true, email: 'aws+p@example.com', deployRegions: ['us-west-2', 'eu-west-1'] },
    },
    pipeline: { requireProductionApproval: true },
    ...overrides,
  } as ProjectConfig;
}

test('project builds explicitly use CodePipeline source and artifacts', () => {
  for (const build of Object.values(synthPipeline(project()).findResources('AWS::CodeBuild::Project')) as any[]) {
    expect(build.Properties.Source.Type).toBe('CODEPIPELINE');
    expect(build.Properties.Artifacts.Type).toBe('CODEPIPELINE');
  }
});

test.each(['account-only', 'no-enabled-envs'])('project with %s has no pipeline, trigger or nonexistent build-role grants', (mode) => {
  const p = mode === 'account-only' ? project({ repository: false }) : project({ environments: {} });
  const t = synthPipeline(p);
  t.resourceCountIs('AWS::CodePipeline::Pipeline', 0);
  t.resourceCountIs('AWS::CodeBuild::Project', 0);
  t.resourceCountIs('AWS::Events::Rule', 0);
  expect(projectBuildRoleArns(p, '222222222222', 'us-west-2')).toEqual([]);
});

function synthRepos(projects: { key: string; repository: string | false }[], extra: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new AppReposStack(app, 'R', {
    projects,
    orgInfraAccountId: '222222222222',
    orgInfraEventBusArn: 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge-org-bus',
    organizationName: 'example-org',
    orgInfraRegion: 'us-west-2',
    env: { account: '333333333333', region: 'us-west-2' },
    ...extra,
  });
  return Template.fromStack(stack);
}

function repoReadRoleTrust(t: ReturnType<typeof Template.fromStack>): string {
  const role = Object.values(t.findResources('AWS::IAM::Role')).find(
    (r: any) => r.Properties.RoleName === 'AppGitReadRolePayments794376618c84',
  ) as any;
  expect(role).toBeTruthy();
  return JSON.stringify(role.Properties.AssumeRolePolicyDocument);
}

function synthPipeline(p: ProjectConfig, extra: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeProjectPipelineStack(app, 'P', {
    project: p,
    homeRegion: 'us-west-2',
    accountIds: { beta: '666666666666', prod: '777777777777' },
    imagesAccountId: '',
    artifactBucketName: 'org-forge-artifacts-example-org-payments',
    appRepositoryName: 'payments',
    appRepositoryArn: 'arn:aws:codecommit:us-west-2:333333333333:payments',
    appGitReadRoleArn: 'arn:aws:iam::333333333333:role/AppGitReadRolePayments',
    sourceAccountId: '333333333333',
    env: { account: '222222222222', region: 'us-west-2' },
    ...extra,
  });
  return Template.fromStack(stack);
}

/** Evaluate the Fn::Join/Ref tokens a synthesized ARN holds so tests assert the real string. */
function evalToken(token: unknown): string {
  if (typeof token === 'string') return token;
  const obj = token as Record<string, unknown>;
  if (obj && 'Fn::Join' in obj) {
    const [sep, parts] = obj['Fn::Join'] as [string, unknown[]];
    return parts.map(evalToken).join(sep);
  }
  if (obj && 'Ref' in obj) {
    const ref = obj.Ref as string;
    return ref === 'AWS::Partition' ? 'aws' : `<ref:${ref}>`;
  }
  return JSON.stringify(obj);
}

test('app repos retained, organization name rejected', () => {
  expect(appGitReadRoleName('my-app')).toBe('AppGitReadRoleMyApp681788d2c5dd');  const t = synthRepos([
    { key: 'payments', repository: 'payments' },
    { key: 'analytics', repository: false },
  ]);
  const repos = Object.values(t.findResources('AWS::CodeCommit::Repository')) as any[];
  expect(repos).toHaveLength(1);
  expect(repos[0].DeletionPolicy).toBe('Retain');
  expect(repos[0].Properties.RepositoryName).toBe('payments');
  expect(() => synthRepos([{ key: 'x', repository: 'organization' }])).toThrow(/organization/i);
});

test('repo read role trusts the org-infra account conditioned on known pipeline role ARNs', () => {
  const t = synthRepos([{ key: 'payments', repository: 'payments' }], {
    pipelineRoleArns: { payments: 'arn:aws:iam::222222222222:role/OrgForgeProjectPipelineRolePayments' },
  });
  const trust = repoReadRoleTrust(t);
  // Account principal (exists from birth) + exact-ARN condition — the
  // unresolved role ARN never appears as a principal.
  expect(trust).toContain('222222222222:root');
  expect(trust).toContain('aws:PrincipalArn');
  expect(trust).toContain('arn:aws:iam::222222222222:role/OrgForgeProjectPipelineRolePayments');
  expect(trust).not.toContain('"Principal": {"AWS": "arn:aws:iam::222222222222:role/');
});

test('repo read role derives exact project pipeline trust even without optional role context', () => {
  const trust = repoReadRoleTrust(synthRepos([{ key: 'payments', repository: 'payments' }]));
  expect(trust).toContain('222222222222:root');
  expect(trust).toContain('aws:PrincipalArn');
  expect(trust).toContain('arn:aws:iam::222222222222:role/OrgForgeProjectPipelineRolePayments9d46cbfcbba3');
});

test('pipeline stages beta, approval, prod with regions', () => {
  const t = synthPipeline(project());
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  expect(pipelines).toHaveLength(1);
  const stages = pipelines[0].Properties.Stages.map((s: any) => s.Name);
  expect(stages).toEqual(['Source', 'deploy-beta-us-west-2-5159b603a8fc', 'Approval', 'deploy-prod-us-west-2-fc7591785720', 'deploy-prod-eu-west-1-07d2ea3631aa']);
  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  const prodProjects = projects.filter((p) => JSON.stringify(p).includes('777777777777'));
  expect(prodProjects.length).toBeGreaterThanOrEqual(2);

  const noApproval = { ...project(), pipeline: { requireProductionApproval: false } };
  const stages2 = (Object.values(synthPipeline(noApproval).findResources('AWS::CodePipeline::Pipeline')) as any[])[0].Properties.Stages.map((s: any) => s.Name);
  expect(stages2).toEqual(['Source', 'deploy-beta-us-west-2-5159b603a8fc', 'deploy-prod-us-west-2-fc7591785720', 'deploy-prod-eu-west-1-07d2ea3631aa']);
});

test('deploy actions assume member roles only', () => {
  const t = synthPipeline(project());
  const json = JSON.stringify(t.toJSON());
  expect(json).toContain('arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole');
  expect(json).toContain('arn:aws:iam::777777777777:role/OrgForgeMemberDeployRole');
  expect(json).not.toContain('EnvironmentReadOnly');
  expect(json).not.toContain('OrganizationAdmin');
});

test('deploy buildspec exports full credentials and region', () => {
  const t = synthPipeline(project());
  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  for (const p of projects) {
    const commands = JSON.stringify(p.Properties.Source.BuildSpec);
    expect(commands).toContain('AWS_SECRET_ACCESS_KEY');
    expect(commands).toContain('AWS_SESSION_TOKEN');
    expect(commands).toContain('AWS_REGION');
  }
});

test('deploy builds can assume member roles', () => {
  const t = synthPipeline(project());
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
  const assume = policies.filter((p) => JSON.stringify(p.Properties.PolicyDocument).includes('sts:AssumeRole'));
  expect(assume.length).toBeGreaterThan(0);
  expect(JSON.stringify(assume)).toContain('arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole');
});

test('approval gates prod even without beta', () => {
  const p = project();
  p.environments.beta!.enabled = false;
  const t = synthPipeline(p);
  const stages = (Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[])[0].Properties.Stages.map((s: any) => s.Name);
  expect(stages).toContain('Approval');
  expect(stages.indexOf('Approval') < stages.findIndex((s: string) => s.startsWith('deploy-prod-'))).toBe(true);
});

test('pipeline roles have fixed names', () => {
  const t = synthPipeline(project());
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const names = roles.map((r) => r.Properties.RoleName).filter(Boolean);
  expect(names).toContain('OrgForgeProjectPipelineRolePayments9d46cbfcbba3');
});

test('pipeline source uses the app read role', () => {
  const t = synthPipeline(project());
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  const source = pipelines[0].Properties.Stages.find((s: any) => s.Name === 'Source').Actions[0];
  expect(source.Configuration.RepositoryName).toBe('payments');
  expect(source.RoleArn).toBe('arn:aws:iam::333333333333:role/AppGitReadRolePayments');
  expect(JSON.stringify(source.Configuration)).not.toContain('OutputArtifactName');
});

test('deploy builds can push project images', () => {
  const t = synthPipeline(project(), { imagesAccountId: '555555555555' });
  const text = JSON.stringify(t.toJSON());
  expect(text).toContain('arn:aws:ecr:us-west-2:555555555555:repository/org-forge/payments');
  for (const action of ['PutImage', 'InitiateLayerUpload', 'UploadLayerPart', 'CompleteLayerUpload']) {
    expect(text).toContain(action);
  }
  expect(text).toContain('ecr:GetAuthorizationToken');
});

test('no image grants without images account', () => {
  const text = JSON.stringify(synthPipeline(project(), { imagesAccountId: '' }).toJSON());
  expect(text).not.toContain('ecr:PutImage');
});

test('project pipeline role runs builds and assumes the app read role', () => {
  const t = synthPipeline(project());
  const text = JSON.stringify(t.toJSON());
  for (const action of ['codebuild:StartBuild', 'codebuild:BatchGetBuilds']) expect(text).toContain(action);
  expect(text).toContain('sts:AssumeRole');
  expect(text).toContain('AppGitReadRolePayments');
});

test('app builds read artifacts', () => {
  const t = synthPipeline(project());
  const json = t.toJSON() as any;
  const roles = Object.entries(json.Resources).filter(
    ([, r]: any) => r.Type === 'AWS::IAM::Role' && JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('codebuild.amazonaws.com'),
  );
  expect(roles.length).toBeGreaterThanOrEqual(1);
  const policies = Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy') as any[];
  for (const [logicalId] of roles) {
    const attached = policies.filter((p) => JSON.stringify(p.Properties.Roles ?? []).includes(logicalId as string));
    expect(JSON.stringify(attached), `build role ${logicalId} reads artifacts`).toContain('s3:GetObject');
  }
});

test('each repo forwards pushes to the org bus', () => {
  const t = synthRepos([
    { key: 'payments', repository: 'payments' },
    { key: 'analytics', repository: false },
  ]);
  const rules = Object.values(t.findResources('AWS::Events::Rule')) as any[];
  expect(rules).toHaveLength(1);
  const rule = JSON.stringify(rules[0]);
  expect(rule).toContain('aws.codecommit');
  expect(rule).toContain('payments');
  expect(rule).toContain('org-forge-org-bus');
});

test('app read role has archive and bucket grants', () => {
  const t = synthRepos([{ key: 'payments', repository: 'payments' }]);
  const text = JSON.stringify(t.toJSON());
  for (const action of ['codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive', 's3:GetObject']) {
    expect(text).toContain(action);
  }
  expect(text).toContain('org-forge-artifacts-example-org-payments');
});

test('project artifact bucket admits the app read role', () => {
  const t = synthPipeline(project());
  const text = JSON.stringify(t.toJSON());
  expect(text).toContain('AWS::S3::BucketPolicy');
  expect(text).toContain('AppGitReadRolePayments');
});

test('project artifacts use a dedicated CMK with condition-gated app read admission', () => {
  const t = synthPipeline(project());
  const json = t.toJSON() as any;
  const keys = Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::KMS::Key') as any[];
  expect(keys).toHaveLength(1);
  expect(keys[0].DeletionPolicy).toBe('Retain');
  expect(keys[0].UpdateReplacePolicy).toBe('Retain');
  expect(JSON.stringify(keys[0].Properties.EnableKeyRotation)).toBe('true');
  expect(JSON.stringify(Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::KMS::Alias'))).toContain(
    'alias/org-forge-artifacts-example-org-payments',
  );
  const pipelines = Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::CodePipeline::Pipeline') as any[];
  const store = pipelines[0].Properties.ArtifactStore;
  expect(store.EncryptionKey.Type).toBe('KMS');
  expect(JSON.stringify(store.EncryptionKey.Id)).toContain('Arn');
  const text = JSON.stringify(Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::S3::BucketPolicy'));
  expect(text).toContain('333333333333:root');
  expect(text).toContain('aws:PrincipalArn');
  expect(text).toContain('AppGitReadRolePayments');
  const keyPolicy = JSON.stringify(keys[0].Properties.KeyPolicy);
  expect(keyPolicy).toContain('AppGitReadRolePayments');
});

test('app read roles get GetRepository and alias-conditioned artifact key grants', () => {
  const t = synthRepos([{ key: 'payments', repository: 'payments' }]);
  const text = JSON.stringify(t.toJSON());
  expect(text).toContain('codecommit:GetRepository');
  expect(text).toContain('kms:ResourceAliases');
  expect(text).not.toContain('kms:RequestAlias');
  expect(text).toContain('alias/org-forge-artifacts-example-org-payments');
  expect(text).toContain(':kms:us-west-2:222222222222:key/*');
});

test('each project adds a receiving rule on the org bus', () => {
  const t = synthPipeline(project(), { sourceAccountId: '333333333333' });
  const rules = Object.values(t.findResources('AWS::Events::Rule')) as any[];
  expect(rules).toHaveLength(1);
  const rule = rules[0].Properties;
  expect(rule.EventBusName).toBe('org-forge-org-bus');
  expect(rule.EventPattern.source).toEqual(['aws.codecommit']);
  expect(rule.EventPattern.detail.repositoryName).toEqual(['payments']);
  expect(rule.EventPattern.detail.referenceType).toEqual(['branch']);
  expect(rule.EventPattern.detail.referenceName).toEqual(['main']);
  const target = rule.Targets[0];
  expect(evalToken(target.Arn)).toBe('arn:aws:codepipeline:us-west-2:222222222222:orgforge-payments-pipeline-b8db6472e40a');
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const trigger = roles.find((r: any) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('events.amazonaws.com'));
  expect(trigger).toBeTruthy();
  expect(JSON.stringify(target.RoleArn)).toContain('Fn::GetAtt');
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
  const start = policies.flatMap((p: any) => p.Properties.PolicyDocument.Statement).find((s: any) =>
    JSON.stringify(s.Action).includes('codepipeline:StartPipelineExecution'),
  );
  expect(JSON.stringify(start.Resource)).toContain('orgforge-payments-pipeline-b8db6472e40a');
});

test('deploy build role name is deterministic', () => {
  expect(projectBuildRoleName('payments', 'Beta', 'us-west-2')).toBe('OrgForgeProjectBuildRolePaymentsBetaUsWest2a517ded3ea04');
});

test('deploy builds carry deterministic role names', () => {
  const t = synthPipeline(project());
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const names = roles.map((r) => r.Properties.RoleName).filter(Boolean);
  expect(names).toContain('OrgForgeProjectBuildRolePaymentsBetaUsWest2a517ded3ea04');
  expect(names).toContain('OrgForgeProjectBuildRolePaymentsProdUsWest213f8b6bb78fa');
  expect(names).toContain('OrgForgeProjectBuildRolePaymentsProdEuWest134aa2c45814f');
});

test('build contract installs before deployment and enforces local CDK v2', () => {
  const projects = Object.values(synthPipeline(project()).findResources('AWS::CodeBuild::Project')) as any[];
  for (const build of projects) {
    const spec = JSON.parse(build.Properties.Source.BuildSpec);
    expect(spec.phases.install['runtime-versions'].nodejs).toBe(22);
    const commands = spec.phases.install.commands.join('\n');
    expect(commands).toContain('pnpm@11.10.0');
    expect(commands).toContain('if [ -f pnpm-lock.yaml ]');
    expect(commands).toContain('--frozen-lockfile');
    expect(commands).not.toContain('|| pnpm install');
    expect(commands).toContain("require('aws-cdk/package.json')");
    expect(spec.phases.build.commands.join('\n')).toContain('pnpm exec cdk synth');
  }
});
