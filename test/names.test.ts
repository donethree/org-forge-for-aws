import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { boundedName } from '../lib/config/names.js';
import { projectBuildRoleName, projectPipelineRoleName, projectArtifactBucketName, OrgForgeProjectPipelineStack } from '../lib/infrastructure/project-pipeline-stack.js';
import { organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { appGitReadRoleName, AppReposStack } from '../lib/source/app-repos-stack.js';
import { projectStackName } from '../lib/management/org-forge-project-stack.js';
import { projectPipelineStackName } from '../lib/pipeline/member-targets.js';
import { nativeContext } from './fixtures/native-context.js';

test('all derived physical names honor complete service limits at maximum supported inputs', () => {
  const project = 'p'.repeat(32); const org = 'o'.repeat(41);
  for (const name of [projectBuildRoleName(project, 'Sandbox' + 's'.repeat(40), 'ap-southeast-7'), projectPipelineRoleName(project), appGitReadRoleName(project)]) {
    expect(name).toMatch(/^[A-Za-z0-9+=,.@_-]{1,64}$/);
  }
  for (const name of [projectArtifactBucketName(org, project), organizationArtifactBucketName(org)]) expect(name).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  for (const name of [projectStackName(project), projectPipelineStackName(project)]) expect(name).toMatch(/^[A-Za-z][A-Za-z0-9-]{0,127}$/);
});
test('normalization, boundary truncation and input-part boundaries cannot alias distinct raw identities', () => {
  for (const style of ['iam', 'logical', 's3', 'stage', 'ecr'] as const) {
    const a = boundedName('Prefix', ['foo-bar', 'x'.repeat(100)], 63, style);
    const b = boundedName('Prefix', ['foo.bar', 'x'.repeat(100)], 63, style);
    expect(a).not.toBe(b); expect(a.length).toBeLessThanOrEqual(63);
    expect(a).toMatch(/[a-f0-9]{12}$/);
    expect(boundedName('Prefix', ['a', 'bc'], 63, style)).not.toBe(boundedName('Prefix', ['ab', 'c'], 63, style));
    if (style === 'logical') expect(a).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
  }
});
test('real source/project stacks use bounded role, bucket, stage and action names, including sandbox+region suffixes', () => {
  const f = nativeContext(); const project = structuredClone(f.config.projects[0]);
  project.key = 'p'.repeat(32); project.environments = { sandbox: [{ name: 's'.repeat(40), accountName: 'sandbox-long', email: 'sandbox@example.com', enabled: true, deployRegions: ['us-west-2', 'eu-west-1'] }] };
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const source = new AppReposStack(app, 'Source', { projects: [project], orgInfraAccountId: '222222222222', orgInfraRegion: 'us-west-2', organizationName: 'o'.repeat(41), orgInfraEventBusArn: 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge-org-bus' });
  const pipeline = new OrgForgeProjectPipelineStack(app, 'Pipeline', { project, homeRegion: 'us-west-2', accountIds: { ['s'.repeat(40)]: '666666666666' },
    appRepositoryName: 'app', appRepositoryArn: 'arn:aws:codecommit:us-west-2:333333333333:app', appGitReadRoleArn: `arn:aws:iam::333333333333:role/${appGitReadRoleName(project.key)}`,
    artifactBucketName: projectArtifactBucketName('o'.repeat(41), project.key), sourceAccountId: '333333333333' });
  for (const stack of [source, pipeline]) for (const resource of Object.values(Template.fromStack(stack).toJSON().Resources) as any[]) {
    if (resource.Type === 'AWS::IAM::Role' && resource.Properties.RoleName) expect(resource.Properties.RoleName.length).toBeLessThanOrEqual(64);
    if (resource.Type === 'AWS::S3::Bucket') expect(resource.Properties.BucketName.length).toBeLessThanOrEqual(63);
    if (resource.Type === 'AWS::CodePipeline::Pipeline') for (const stage of resource.Properties.Stages) {
      expect(stage.Name).toMatch(/^[A-Za-z0-9.@_-]{1,100}$/);
      for (const action of stage.Actions) expect(action.Name).toMatch(/^[A-Za-z0-9.@_-]{1,100}$/);
    }
  }
});
