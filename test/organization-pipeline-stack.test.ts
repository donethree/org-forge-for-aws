import { beforeAll, expect, test } from 'vitest';
import { parse } from 'yaml';
import { organizationPipelineFixture } from './fixtures/pipeline.js';

let fixture: ReturnType<typeof organizationPipelineFixture>;
beforeAll(() => { fixture = organizationPipelineFixture(); });
const resources = (type: string): any[] => Object.values(fixture.template.findResources(type));

test('organization CDK Pipeline is V2/QUEUED and has self-mutation before approved native reconciliation', () => {
  const pipeline = resources('AWS::CodePipeline::Pipeline')[0].Properties;
  expect(pipeline).toMatchObject({ Name: 'OrgForgeOrganizationPipeline', PipelineType: 'V2', ExecutionMode: 'QUEUED' });
  const actions = pipeline.Stages.flatMap((s: any, stage: number) => s.Actions.map((a: any) => ({ ...a, stage })));
  const mutation = actions.find((a: any) => /SelfMutat/i.test(a.Name));
  const approval = actions.find((a: any) => a.ActionTypeId.Category === 'Approval');
  const reconcile = actions.find((a: any) => /Reconcile/.test(a.Name));
  expect(mutation).toBeTruthy(); expect(approval).toBeTruthy(); expect(reconcile).toBeTruthy();
  expect(mutation.stage).toBeLessThan(approval.stage);
  expect(reconcile.stage > approval.stage || reconcile.stage === approval.stage && reconcile.RunOrder > approval.RunOrder).toBe(true);
});

test('only native reconciliation can assume the exact bound management role; no wildcard-account management fallback', () => {
  const roles = resources('AWS::IAM::Role');
  expect(roles.map((r) => r.Properties.RoleName)).toEqual(expect.arrayContaining(['OrgForgePipelineRole', 'OrgForgeDeployBuildRole', 'OrgForgePipelineSynthRole', 'OrgForgePipelineSelfMutationRole']));
  const policies = resources('AWS::IAM::Policy');
  const grants = policies.flatMap((p) => p.Properties.PolicyDocument.Statement).filter((s) => JSON.stringify(s.Resource).includes('OrgForgeDeploymentRole'));
  expect(grants).toHaveLength(1);
  expect(grants[0].Resource).toBe('arn:aws:iam::111111111111:role/OrgForgeDeploymentRole');
  expect(JSON.stringify(fixture.template.toJSON())).not.toContain('arn:aws:iam::*:role/OrgForgeDeploymentRole');
});

test('source is local CodeCommit main, with no forwarding buses, read roles or cross-account artifact admission', () => {
  const source = resources('AWS::CodePipeline::Pipeline')[0].Properties.Stages[0].Actions[0];
  expect(source.Configuration).toMatchObject({ RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: false });
  expect(source.OutputArtifacts).toHaveLength(1);
  for (const type of ['AWS::Events::EventBus', 'AWS::Events::EventBusPolicy']) fixture.template.resourceCountIs(type, 0);
  expect(JSON.stringify(fixture.template.toJSON())).not.toMatch(/333333333333|OrgForgeGitReadRole|events:PutEvents/);
  const rules = resources('AWS::Events::Rule');
  expect(rules).toHaveLength(1);
  expect(rules[0].Properties.EventBusName).toBeUndefined();
  expect(JSON.stringify(rules[0].Properties.EventPattern)).toContain('arn:aws:codecommit:us-west-2:222222222222:organization');
  expect(JSON.stringify(rules[0].Properties.Targets[0].Arn)).toContain('codepipeline');
});

test('all builds consume CodePipeline artifacts with frozen/pinned tooling and the synth emits only pipeline assembly', () => {
  const builds = resources('AWS::CodeBuild::Project');
  for (const build of builds) {
    expect(build.Properties.Source.Type).toBe('CODEPIPELINE'); expect(build.Properties.Artifacts.Type).toBe('CODEPIPELINE');
    expect(parse(build.Properties.Source.BuildSpec).phases.install['runtime-versions'].nodejs).toBe(22);
  }
  const synth = builds.find((b) => JSON.stringify(b.Properties.ServiceRole).includes('Synth'))!;
  const synthSpec = parse(synth.Properties.Source.BuildSpec);
  expect(synthSpec.phases.install.commands).toContain('pnpm install --frozen-lockfile');
  expect(synthSpec.phases.build.commands.join(' ')).toContain('bin/organization-pipeline.ts');
  const reconcile = builds.find((b) => JSON.stringify(b.Properties.ServiceRole).includes('DeployBuildRole'))!;
  expect(reconcile.Properties.Environment.EnvironmentVariables).toContainEqual({ Name: 'ORG_FORGE_MANAGEMENT_ACCOUNT_ID', Value: '111111111111', Type: 'PLAINTEXT' });
  expect(parse(reconcile.Properties.Source.BuildSpec).phases.build.commands).toContain('pnpm exec tsx bin/phase2.ts');
});

test('native pipeline template remains direct-body compatible and retains its real artifact stores', () => {
  expect(Buffer.byteLength(JSON.stringify(fixture.template.toJSON()))).toBeLessThan(51_200);
  for (const type of ['AWS::S3::Bucket', 'AWS::CodePipeline::Pipeline']) {
    expect(resources(type)).toHaveLength(1); expect(resources(type)[0].DeletionPolicy).toBe('Retain');
  }
  expect(resources('AWS::KMS::Key')).toEqual([]);
  expect(resources('AWS::KMS::Alias')).toEqual([]);
});
