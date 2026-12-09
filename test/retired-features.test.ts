import { App } from 'aws-cdk-lib';
import { CfnRepository } from 'aws-cdk-lib/aws-codecommit';
import { expect, test } from 'vitest';
import starter from '../config/organization.config.example.js';
import synthetic from './fixtures/config.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { desiredMemberTargets } from '../lib/pipeline/deployment-manifest.js';
import { deploymentTargetSchema } from '../lib/pipeline/deployment-target.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';
import { selectTemplateFiles } from '../lib/packaging/template-files.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { nativeContext } from './fixtures/native-context.js';

test('a starter installation has no application declarations', () => {
  expect(starter.projects).toEqual([]);
  expect(validateOrganizationConfig(starter).projects).toEqual([]);
});

test.each([
  ['images account', (c: any) => { c.foundation.images = { accountName: 'images', enabled: true, amiShares: [] }; }],
  ['AMI shares', (c: any) => { c.amiShares = [{ name: 'base', amiIds: ['ami-0123'], projects: ['example'] }]; }],
  ['runtime pull grants', (c: any) => { c.projects[0].environments.beta.runtimePullRoleNames = ['Application']; }],
  ['generated pipeline configuration', (c: any) => { c.projects[0].pipeline = { requireProductionApproval: true }; }],
])('rejects obsolete %s before recording native intent', async (_, corrupt) => {
  const config = validateOrganizationConfig(synthetic); // prove rejection is not an unrelated invalid base
  corrupt(config);
  const f = nativePhase2Fixture();
  await expect(runPhase2(f.deps, { config, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow();
  expect(f.writes).toEqual([]);
});

test('delivery defaults follow repositories, not platform-owned application stages', () => {
  const c = structuredClone(synthetic) as any;
  expect(validateOrganizationConfig(c).projects[0].delivery).toEqual({ enabled: true, branch: 'main' });
  c.projects[0].repository = false;
  expect(validateOrganizationConfig(c).projects[0].delivery).toEqual({ enabled: false, branch: 'main' });
  c.projects[0].delivery = { enabled: true, branch: 'main' };
  expect(() => validateOrganizationConfig(c)).toThrow(/repository/i);
});

test('application repositories precede account readiness without generating pipelines or cross-account grants', () => {
  const { config, context } = nativeContext();
  config.projects.push({ key: 'analytics', templateVersion: '1.0', repository: 'analytics', environments: {}, scps: [], delivery: { enabled: true, branch: 'main' } },
    { key: 'accounts-only', templateVersion: '0.1', repository: false, environments: {}, scps: [], delivery: { enabled: false, branch: 'main' } });
  const targets = desiredMemberTargets({ config, generated: context.generated });
  expect(targets.filter((t) => t.purpose === 'pipeline').map((t) => t.stackName)).toEqual(['OrganizationPipelineStack']);
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = composeMemberStacks(app, { config, generated: context.generated, targets, context });
  const repos = stacks.find((s) => s.stackName === 'AppReposStack')!;
  expect(repos.node.findAll().filter((n): n is CfnRepository => n instanceof CfnRepository).map((r) => r.repositoryName).sort()).toEqual(['analytics', 'payments']);
  expect(repos.node.findAll().some((n: any) => ['AWS::IAM::Role', 'AWS::Events::Rule', 'AWS::CodePipeline::Pipeline', 'AWS::ECR::Repository'].includes(n.cfnResourceType))).toBe(false);
});

test('sanitized archives need no application declaration to import the starter', () => {
  expect(selectTemplateFiles(['config/organization.config.example.ts', 'config/projects/example.project.ts'])).toEqual(['config/organization.config.example.ts']);
});

test('application pipelines cannot be registered as native platform mutation targets', () => {
  expect(() => deploymentTargetSchema.parse({ key: 'member/333333333333/us-west-2/OfP0123456789ab-Pipeline', kind: 'member',
    accountId: '333333333333', region: 'us-west-2', stackName: 'OfP0123456789ab-Pipeline', action: 'deploy', purpose: 'pipeline', projectKey: 'payments' }))
    .toThrow(/project|external|organization/i);
});
