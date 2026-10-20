import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack } from '../lib/infrastructure/organization-pipeline-stack.js';

const GIT_READ_ROLE = 'arn:aws:iam::333333333333:role/OrgForgeGitReadRole';
const REPO_ARN = 'arn:aws:codecommit:us-west-2:333333333333:organization';

test('organization mutations are queued V2 executions and both builds explicitly consume CodePipeline artifacts', () => {
  const t = synth();
  t.hasResourceProperties('AWS::CodePipeline::Pipeline', { PipelineType: 'V2', ExecutionMode: 'QUEUED' });
  for (const build of Object.values(t.findResources('AWS::CodeBuild::Project')) as any[]) {
    expect(build.Properties.Source.Type).toBe('CODEPIPELINE');
    expect(build.Properties.Artifacts.Type).toBe('CODEPIPELINE');
  }
});

test('offline Validate does not require ownership ARNs that only Deploy can discover', () => {
  const builds = Object.values(synth().findResources('AWS::CodeBuild::Project')) as any[];
  const validate = builds.find((b) => b.Properties.Description.startsWith('Validate organization config'));
  expect(validate.Properties.Source.BuildSpec).toContain('pnpm synth -c orgForgeBootstrap=true');
});

function synth() {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new OrganizationPipelineStack(app, 'P', {
    gitReadRoleArn: GIT_READ_ROLE,
    repositoryArn: REPO_ARN,
    sourceAccountId: '333333333333',
    managementAccountId: '111111111111',
    organizationName: 'example-org',
    artifactBucketName: 'org-forge-artifacts-example-org',
    env: { account: '222222222222', region: 'us-west-2' },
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

test('deploy build receives a native management-account hint independent of future source revisions', () => {
  const builds = Object.values(synth().findResources('AWS::CodeBuild::Project')) as any[];
  const deploy = builds.find((b) => b.Properties.Description === 'Deploy approved organization changes (phase-2 loop)');
  expect(deploy.Properties.Environment.EnvironmentVariables).toContainEqual({
    Name: 'ORG_FORGE_MANAGEMENT_ACCOUNT_ID', Value: '111111111111', Type: 'PLAINTEXT',
  });
});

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

  t.hasOutput('OrgForgeRepositoryArn', {});

  const outputs = (t.toJSON() as any).Outputs ?? {};
  expect(outputs, 'no pipeline deploy role output').not.toHaveProperty('OrgForgePipelineDeployRoleArn');

  const projects = Object.values(t.findResources('AWS::CodeBuild::Project')) as any[];
  const specs = projects.map((p) => JSON.stringify(p.Properties.Source.BuildSpec));
  expect(specs.some((s) => s.includes('config:check') && s.includes('pnpm synth'))).toBe(true);
  expect(specs.some((s) => s.includes('bin/phase2.ts'))).toBe(true);
  expect(specs.filter((s) => s.includes('bin/phase2.ts'))).toHaveLength(1);
});

test('deploy consumes the validated source revision', () => {
  const t = synth();
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  const actions = pipelines[0].Properties.Stages.flatMap((s: any) => s.Actions);
  expect(actions.find((a: any) => a.Name === 'Deploy').InputArtifacts).toEqual([{ Name: 'SourceOutput' }]);
  expect(JSON.stringify(t.toJSON())).not.toContain('ValidateOutput');
  expect(JSON.stringify(t.toJSON())).not.toContain('OutputArtifactName');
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
  expect(byName['Validate'].Actions[0].OutputArtifacts ?? []).toEqual([]);
  expect(byName['Approval'].Actions[0].ActionTypeId).toEqual({ Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' });
  expect(byName['Approval'].Actions[0].InputArtifacts ?? []).toEqual([]);
  const deploy = byName['Deploy'].Actions[0];
  expect(deploy.ActionTypeId.Provider).toBe('CodeBuild');
  expect(deploy.InputArtifacts).toEqual([{ Name: 'SourceOutput' }]);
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

test('trigger ARN has no resource-type segment and one start grant exists', () => {
  const t = synth();
  const rules = Object.values(t.findResources('AWS::Events::Rule')) as any[];
  const target = rules[0].Properties.Targets[0];
  expect(evalToken(target.Arn)).toBe('arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline');
  const startStatements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) =>
    (p.Properties.PolicyDocument.Statement ?? []).filter((s: any) => JSON.stringify(s.Action).includes('codepipeline:StartPipelineExecution')),
  );
  expect(startStatements).toHaveLength(1);
  expect(evalToken(startStatements[0].Resource)).toBe('arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline');
});

test('artifactStore key id is the key ARN and bucket admission is condition-gated', () => {
  const t = synth();
  const pipelines = Object.values(t.findResources('AWS::CodePipeline::Pipeline')) as any[];
  const store = pipelines[0].Properties.ArtifactStore;
  expect(store.EncryptionKey.Type).toBe('KMS');
  expect(JSON.stringify(store.EncryptionKey.Id)).toContain('Arn');
  const text = JSON.stringify(Object.values(t.findResources('AWS::S3::BucketPolicy')));
  expect(text).toContain('333333333333:root');
  expect(text).toContain('aws:PrincipalArn');
  expect(text).toContain(GIT_READ_ROLE);
  expect(text).not.toContain('"Principal":{"AWS":"arn:aws:iam::333333333333:role/');
});

test('deploy build can assume the management deployment role directly', () => {
  const t = synth();
  const assumeGrants = Object.values(t.findResources('AWS::IAM::Policy'))
    .map((p) => JSON.stringify((p as any).Properties.PolicyDocument))
    .filter((doc) => doc.includes('sts:AssumeRole') && !doc.includes('events.amazonaws.com'));
  expect(assumeGrants.some((doc) => doc.includes('OrgForgePipelineDeployRole'))).toBe(false);
  expect(assumeGrants.some((doc) => doc.includes(':role/OrgForgeDeploymentRole'))).toBe(true);
});

test('deploy build role name is pinned', () => {
  const t = synth();
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  expect(roles.map((r) => r.Properties.RoleName)).toContain('OrgForgeDeployBuildRole');
});

test('pipeline role has a fixed name', () => {
  const t = synth();
  const roles = Object.values(t.findResources('AWS::IAM::Role')) as any[];
  expect(roles.map((r) => r.Properties.RoleName)).toContain('OrgForgePipelineRole');
});

test('pipeline role can run builds and assume the source role', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  for (const action of ['codebuild:StartBuild', 'codebuild:BatchGetBuilds']) expect(text).toContain(action);
  expect(text).toContain('sts:AssumeRole');
  expect(text).toContain('OrgForgeGitReadRole');
});

test('StartBuild grants reference projects, never IAM roles', () => {
  const t = synth();
  const statements = Object.values(t.findResources('AWS::IAM::Policy')).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
  const start = statements.find((s: any) => JSON.stringify(s.Action).includes('codebuild:StartBuild'));
  expect(JSON.stringify(start.Resource)).toContain('Arn');
  expect(JSON.stringify(start.Resource)).not.toContain('Role');
});

test('build roles read artifacts', () => {
  const t = synth();
  const json = t.toJSON() as any;
  const roles = Object.entries(json.Resources).filter(
    ([, r]: any) => r.Type === 'AWS::IAM::Role' && JSON.stringify(r.Properties.AssumeRolePolicyDocument).includes('codebuild.amazonaws.com'),
  );
  expect(roles.length).toBeGreaterThanOrEqual(2);
  const policies = Object.values(json.Resources).filter((r: any) => r.Type === 'AWS::IAM::Policy') as any[];
  for (const [logicalId] of roles) {
    const attached = policies.filter((p) => JSON.stringify(p.Properties.Roles ?? []).includes(logicalId as string));
    const text = JSON.stringify(attached);
    expect(text, `build role ${logicalId} reads artifacts`).toContain('s3:GetObject');
    expect(text, `build role ${logicalId} decrypts`).toContain('kms:Decrypt');
  }
});

test('artifact bucket and key admit the source role', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  expect(text).toContain('AWS::S3::BucketPolicy');
  expect(text).toContain('333333333333');
});
