import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { SourceInfrastructureStack } from '../lib/source/source-infrastructure-stack.js';

const BUS = 'arn:aws:events:us-west-2:222222222222:event-bus/org-forge';

function synth(props: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new SourceInfrastructureStack(app, 'S', {
    organizationName: 'example-org',
    orgInfraEventBusArn: BUS,
    orgInfraAccountId: '222222222222',
    artifactBucketArn: 'arn:aws:s3:::org-forge-artifacts-example-org',
    orgInfraRegion: 'us-west-2',
    env: { account: '333333333333', region: 'us-west-2' },
    ...props,
  });
  return Template.fromStack(stack);
}

test('repo retained, read role scoped, trigger wired', () => {
  const t = synth();
  t.resourceCountIs('AWS::CodeCommit::Repository', 1);
  const repos = t.findResources('AWS::CodeCommit::Repository');
  expect(Object.values(repos)[0].DeletionPolicy).toBe('Retain');
  expect(JSON.stringify(Object.values(repos)[0])).toContain('organization');
  const [repoLogicalId] = Object.keys(repos);

  const roles = t.findResources('AWS::IAM::Role');
  const gitRead = Object.values(roles).find((r) => (r as any).Properties.RoleName === 'OrgForgeGitReadRole') as any;
  expect(gitRead).toBeTruthy();
  const trust = JSON.stringify(gitRead.Properties.AssumeRolePolicyDocument);
  expect(trust).toContain('222222222222');
  expect(trust).not.toContain('333333333333');
  expect(trust).toContain('aws:PrincipalArn');
  expect(trust).toContain('arn:aws:iam::222222222222:role/OrgForgePipelineRole');
  const policies = Object.values(t.findResources('AWS::IAM::Policy')) as any[];
  const gitPull = policies.find((p) =>
    JSON.stringify(p.Properties?.PolicyDocument).includes('codecommit:GitPull'),
  );
  expect(gitPull).toBeTruthy();
  const statements = gitPull.Properties.PolicyDocument.Statement as any[];
  expect(statements.some((s) => JSON.stringify(s.Resource).includes(repoLogicalId))).toBe(true);
  for (const s of statements) {
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
    expect(actions).not.toContain('*');
    expect(actions).not.toContain('codecommit:*');
  }

  const rules = t.findResources('AWS::Events::Rule');
  expect(Object.keys(rules)).toHaveLength(1);
  const rule = JSON.stringify(Object.values(rules)[0]);
  expect(rule).toContain(BUS);
  expect(rule).toContain('organization');
  expect(rule).toContain('aws.codecommit');
});

test('source role has archive, bucket, and key grants', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  for (const action of ['codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive', 's3:GetObject', 'kms:Decrypt']) {
    expect(text).toContain(action);
  }
});

test('source role reads the org artifact key by alias condition, not a fabricated alias ARN', () => {
  const t = synth();
  const text = JSON.stringify(t.toJSON());
  expect(text).toContain('codecommit:GetRepository');
  expect(text).toContain('kms:ResourceAliases');
  expect(text).not.toContain('kms:RequestAlias');
  expect(text).toContain('alias/org-forge-artifacts-example-org');
  expect(text).toContain(':kms:us-west-2:222222222222:key/*');
  expect(text).not.toContain(':us-west-2:222222222222:alias/');
});
