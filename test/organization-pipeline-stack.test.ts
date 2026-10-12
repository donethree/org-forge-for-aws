import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack } from '../lib/infrastructure/organization-pipeline-stack.js';

const GIT_READ_ROLE = 'arn:aws:iam::333333333333:role/OrgForgeGitReadRole';
const REPO_ARN = 'arn:aws:codecommit:us-west-2:333333333333:organization';

function synth() {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrganizationPipelineStack(app, 'P', {
    gitReadRoleArn: GIT_READ_ROLE,
    repositoryArn: REPO_ARN,
    sourceAccountId: '333333333333',
    env: { account: '222222222222', region: 'us-west-2' },
  });
  return Template.fromStack(stack);
}

test('source confined, bus locked to source account, deploy role exported', () => {
  const t = synth();

  const pipelines = t.findResources('AWS::CodePipeline::Pipeline');
  expect(Object.keys(pipelines)).toHaveLength(1);
  const stages = (Object.values(pipelines)[0] as any).Properties.Stages as any[];
  const sourceAction = stages.find((s) => s.Name === 'Source').Actions[0];
  expect(sourceAction.Configuration.RepositoryName).toBe('organization');
  expect(sourceAction.Configuration.BranchName).toBe('main');
  expect(sourceAction.RoleArn).toBe(GIT_READ_ROLE);
  expect(JSON.stringify(sourceAction.Configuration)).not.toContain('*');

  const keys = t.findResources('AWS::KMS::Key');
  expect(Object.keys(keys)).toHaveLength(1);
  expect(Object.values(keys)[0].DeletionPolicy).toBe('Retain');
  const keyPolicy = JSON.stringify((Object.values(keys)[0] as any).Properties.KeyPolicy);
  expect(keyPolicy).not.toContain('"Principal":{"AWS":"*"}');

  const buckets = t.findResources('AWS::S3::Bucket');
  expect(Object.values(buckets)[0].DeletionPolicy).toBe('Retain');

  const busPolicies = Object.values(t.findResources('AWS::Events::EventBusPolicy')) as any[];
  expect(busPolicies).toHaveLength(1);
  const statement = JSON.stringify(busPolicies[0].Properties.Statement);
  expect(statement).toContain('events:PutEvents');
  expect(statement).toContain('333333333333');
  expect(statement).not.toContain('222222222222:root');

  t.hasOutput('OrgForgePipelineDeployRoleArn', {});

  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  const specs = projects.map((p) => JSON.stringify(p.Properties.Source.BuildSpec));
  expect(specs.some((s) => s.includes('config:check') && s.includes('pnpm synth'))).toBe(true);
  expect(specs.some((s) => s.includes('bin/phase2.ts'))).toBe(true);
  expect(specs.filter((s) => s.includes('bin/phase2.ts'))).toHaveLength(1);
});

test('pipeline has a fixed name for handoff', () => {
  const t = synth();
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  expect(pipelines[0].Properties.Name).toBe('OrgForgeOrganizationPipeline');
});

test('deploy follows approval follows validate', () => {
  const t = synth();
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  const stages = pipelines[0].Properties.Stages as any[];
  expect(stages.map((s: any) => s.Name)).toEqual(['Source', 'Validate', 'Approval', 'Deploy']);
  const byName = Object.fromEntries(stages.map((s: any) => [s.Name, s]));
  expect(byName['Validate'].Actions[0].ActionTypeId.Provider).toBe('CodeBuild');
  expect(byName['Validate'].Actions[0].OutputArtifacts).toEqual([{ Name: 'ValidateOutput' }]);
  expect(byName['Approval'].Actions[0].ActionTypeId).toEqual({ Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' });
  expect(byName['Approval'].Actions[0].InputArtifacts ?? []).toEqual([]);
  const deploy = byName['Deploy'].Actions[0];
  expect(deploy.ActionTypeId.Provider).toBe('CodeBuild');
  expect(deploy.InputArtifacts).toEqual([{ Name: 'ValidateOutput' }]);
  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  const deployProject = projects.find((p) => JSON.stringify(p.Properties.Source.BuildSpec).includes('bin/phase2.ts'));
  expect(deployProject).toBeTruthy();
  expect(JSON.stringify(deploy.Configuration)).toContain('OrgForgeDeploy');
});

test('trigger targets pipeline ARN via events-dedicated role', () => {
  const t = synth();
  const rules = Object.values(t.findResources('AWS::Events::Rule')) as any[];
  const target = rules[0].Properties.Targets[0];
  expect(JSON.stringify(target.Arn)).toContain('codepipeline');
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  const triggerRole = roles.find((r) => JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('events.amazonaws.com'));
  expect(triggerRole).toBeTruthy();
  expect(JSON.stringify(triggerRole.Properties.Policies ?? Object.values(t.findResources('AWS::IAM::Policy')))).toContain('codepipeline:StartPipelineExecution');
  expect(target.RoleArn).toBeTruthy();
  expect(JSON.stringify(target.RoleArn)).not.toContain('OrgForgePipelineRole');
});

test('deploy build can assume pipeline and management deployment roles', () => {
  const t = synth();
  const assumeGrants = Object.values(t.findResources('AWS::IAM::Policy'))
    .map((p) => JSON.stringify((p as any).Properties.PolicyDocument))
    .filter((doc) => doc.includes('sts:AssumeRole') && !doc.includes('events.amazonaws.com'));
  expect(assumeGrants.some((doc) => doc.includes('OrgForgePipelineDeployRole'))).toBe(true);
  expect(assumeGrants.some((doc) => doc.includes(':role/OrgForgeDeploymentRole'))).toBe(true);
});

test('pipeline role has a fixed name', () => {
  const t = synth();
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  expect(roles.map((r) => r.Properties.RoleName)).toContain('OrgForgePipelineRole');
});
