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

test('declared projects produce no repositories, pipelines or delivery grants in member composition', () => {
  const { config, context } = nativeContext();
  config.projects.push({ key: 'analytics', templateVersion: '1.0', environments: {}, scps: [] });
  const targets = desiredMemberTargets({ config, generated: context.generated });
  expect(targets.filter((t) => t.purpose === 'pipeline').map((t) => t.stackName)).toEqual(['OrganizationPipelineStack']);
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stacks = composeMemberStacks(app, { config, generated: context.generated, targets, context });
  expect(stacks.map((s) => s.stackName).sort()).toEqual(['OrganizationPipelineStack', 'OrganizationSourceStack']);
  expect(stacks.flatMap((s) => s.node.findAll().filter((n): n is CfnRepository => n instanceof CfnRepository).map((r) => r.repositoryName))).toEqual(['organization']);
});

test('sanitized archives need no application declaration to import the starter', () => {
  expect(selectTemplateFiles(['config/organization.config.example.ts', 'config/projects/example.project.ts'])).toEqual(['config/organization.config.example.ts']);
});

test('application pipelines cannot be registered as native platform mutation targets', () => {
  expect(() => deploymentTargetSchema.parse({ key: 'member/333333333333/us-west-2/OfP0123456789ab-Pipeline', kind: 'member',
    accountId: '333333333333', region: 'us-west-2', stackName: 'OfP0123456789ab-Pipeline', action: 'deploy', purpose: 'pipeline', projectKey: 'payments' }))
    .toThrow(/project|external|organization/i);
});
