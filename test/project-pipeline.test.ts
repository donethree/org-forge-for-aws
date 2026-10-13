import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { AppReposStack, appGitReadRoleName } from '../lib/source/app-repos-stack.js';
import { OrgForgeProjectPipelineStack } from '../lib/infrastructure/project-pipeline-stack.js';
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

function synthRepos(projects: { key: string; repository: string | false }[]) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new AppReposStack(app, 'R', { projects, orgInfraAccountId: '222222222222', env: { account: '333333333333', region: 'us-west-2' } });
  return Template.fromStack(stack);
}

function synthPipeline(p: ProjectConfig, extra: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrgForgeProjectPipelineStack(app, 'P', {
    project: p,
    homeRegion: 'us-west-2',
    accountIds: { beta: '666666666666', prod: '777777777777' },
    appRepositoryName: 'payments',
    appRepositoryArn: 'arn:aws:codecommit:us-west-2:333333333333:payments',
    appGitReadRoleArn: 'arn:aws:iam::333333333333:role/AppGitReadRolePayments',
    imagesAccountId: '',
    env: { account: '222222222222', region: 'us-west-2' },
    ...extra,
  });
  return Template.fromStack(stack);
}

test('app repos retained, organization name rejected', () => {
  expect(appGitReadRoleName('my-app')).toBe('AppGitReadRoleMyApp');  const t = synthRepos([
    { key: 'payments', repository: 'payments' },
    { key: 'analytics', repository: false },
  ]);
  const repos = Object.values(t.findResources('AWS::CodeCommit::Repository')) as any[];
  expect(repos).toHaveLength(1);
  expect(repos[0].DeletionPolicy).toBe('Retain');
  expect(repos[0].Properties.RepositoryName).toBe('payments');
  expect(() => synthRepos([{ key: 'x', repository: 'organization' }])).toThrow(/organization/i);
});

test('pipeline stages beta, approval, prod with regions', () => {
  const t = synthPipeline(project());
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  expect(pipelines).toHaveLength(1);
  const stages = pipelines[0].Properties.Stages.map((s: any) => s.Name);
  expect(stages).toEqual(['Source', 'Beta', 'Approval', 'ProdUsWest2', 'ProdEuWest1']);
  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  const prodProjects = projects.filter((p) => JSON.stringify(p).includes('777777777777'));
  expect(prodProjects.length).toBeGreaterThanOrEqual(2);

  const noApproval = { ...project(), pipeline: { requireProductionApproval: false } };
  const stages2 = (Object.values(synthPipeline(noApproval).findResources('AWS::CodePipeline::Pipeline')) as any[])[0].Properties.Stages.map((s: any) => s.Name);
  expect(stages2).toEqual(['Source', 'Beta', 'ProdUsWest2', 'ProdEuWest1']);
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
  expect(stages.indexOf('Approval') < stages.findIndex((s: string) => s.startsWith('Prod'))).toBe(true);
});

test('pipeline roles have fixed names', () => {
  const t = synthPipeline(project());
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const names = roles.map((r) => r.Properties.RoleName).filter(Boolean);
  expect(names).toContain('OrgForgeProjectPipelineRolePayments');
});

test('pipeline source uses the app read role', () => {
  const t = synthPipeline(project());
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  const source = pipelines[0].Properties.Stages.find((s: any) => s.Name === 'Source').Actions[0];
  expect(source.Configuration.RepositoryName).toBe('payments');
  expect(source.RoleArn).toBe('arn:aws:iam::333333333333:role/AppGitReadRolePayments');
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
