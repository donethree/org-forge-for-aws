import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrgForgeBootstrapStack } from '../lib/management/org-forge-bootstrap-stack.js';
import { OrgForgeProjectStack } from '../lib/management/org-forge-project-stack.js';
import { OrgForgeFoundationStack } from '../lib/management/org-forge-foundation-stack.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { composeMemberStacks } from '../lib/pipeline/member-composition.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import synthetic from './fixtures/config.js';
import { nativeContext } from './fixtures/native-context.js';

test('new ownership roots retain every account and its parent OU on rollback/replacement', () => {
  const config = validateOrganizationConfig(synthetic); const app = new App();
  const stacks = [new OrgForgeBootstrapStack(app, 'Root', { config, rootId: 'r-example' }),
    new OrgForgeProjectStack(app, 'Project', { project: config.projects[0], applicationsOuId: 'ou-apps' }),
    new OrgForgeFoundationStack(app, 'Foundation', { config, infrastructureOuId: 'ou-infra' })];
  for (const stack of stacks) {
    const resources = Template.fromStack(stack).toJSON().Resources as Record<string, any>;
    for (const resource of Object.values(resources).filter((r) => ['AWS::Organizations::Account', 'AWS::Organizations::OrganizationalUnit'].includes(r.Type))) {
      expect(resource.DeletionPolicy, resource.Type).toBe('Retain');
      expect(resource.UpdateReplacePolicy, resource.Type).toBe('Retain');
      if (resource.Type === 'AWS::Organizations::Account') {
        for (const parent of resource.Properties.ParentIds) if (parent.Ref) expect(resources[parent.Ref].DeletionPolicy).toBe('Retain');
      }
    }
  }
});

test('cold synth defaults to explicit management-only preview, never malformed member artifacts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'org-forge-preview-'));
  try {
    // Run the synth app directly: the CDK CLI's ambient account discovery is not authorized here.
    execFileSync('pnpm', ['exec', 'tsx', 'bin/organization.ts'], {
      timeout: 40_000, maxBuffer: 1024 * 1024, stdio: 'pipe',
      env: { ...process.env, CDK_OUTDIR: dir, ORG_FORGE_LIVE_CONTEXT: '', AWS_EC2_METADATA_DISABLED: 'true', AWS_PROFILE: undefined, AWS_DEFAULT_PROFILE: undefined,
        AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined, AWS_SESSION_TOKEN: undefined,
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined, AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined },
    });
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    const stacks = Object.entries(manifest.artifacts).filter(([, a]: any) => a.type === 'aws:cloudformation:stack');
    expect(stacks.map(([id]) => id).sort()).toEqual(['OrgForgeBillingStack', 'OrgForgeBootstrapStack']);
    for (const [, artifact] of stacks as [string, any][]) {
      const body = readFileSync(join(dir, artifact.properties.templateFile), 'utf8');
      expect(body).not.toMatch(/arn:aws:iam:::|OrgForgeMemberDeployRole|AWS::CodePipeline::Pipeline|AWS::CodeCommit::Repository/);
    }
  } finally { rmSync(dir, { recursive: true }); }
}, 45_000);

test.each(['', '123', 'arn:aws:iam::222222222222:root'])('concrete member account context rejects %j before creating IAM resources', (accountId) => {
  const app = new App();
  expect(() => new MemberBaselineStack(app, 'Baseline', { initializationMode: 'foundation', orgInfraAccountId: accountId })).toThrow(/account/i);
  expect(app.node.findChild('Baseline').node.children.filter((n) => n.node.id === 'OrgForgeMemberDeployRole')).toEqual([]);
});

test('member composer refuses incomplete generated account context rather than emitting deployable placeholder principals', () => {
  const f = nativeContext(); f.context.generated.accountIds.source = '';
  expect(() => composeMemberStacks(new App(), { config: f.config, generated: f.context.generated })).toThrow(/account|discover/i);
});

test('member baseline also requires its concrete target account instead of an unresolved default environment', () => {
  for (const account of [undefined, '', '123']) {
    expect(() => new MemberBaselineStack(new App(), 'Baseline', { initializationMode: 'foundation', orgInfraAccountId: '222222222222',
      env: { account, region: 'us-west-2' } })).toThrow(/account/i);
  }
});
