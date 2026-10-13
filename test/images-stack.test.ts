import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ImagesStack } from '../lib/images/images-stack.js';

function synth(keys: string[], extra: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new ImagesStack(app, 'I', {
    projectKeys: keys,
    orgInfraAccountId: '222222222222',
    memberAccounts: {},
    env: { account: '444444444444', region: 'us-west-2' },
    ...extra,
  });
  return Template.fromStack(stack);
}

test('per-project retained repos with lifecycle', () => {
  const t = synth(['payments', 'analytics']);
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  expect(repos).toHaveLength(2);
  const names = repos.map((r) => r.Properties.RepositoryName).sort();
  expect(names).toEqual(['org-forge/analytics', 'org-forge/payments']);
  for (const repo of repos) {
    expect(repo.DeletionPolicy).toBe('Retain');
    expect(repo.Properties.ImageTagMutability).toBe('IMMUTABLE');
    expect(JSON.stringify(repo.Properties)).not.toContain('KmsKey');
    expect(JSON.stringify(repo.Properties.LifecyclePolicy)).toContain('30');
  }
  t.hasOutput('PaymentsRepositoryUri', {});
  t.hasOutput('AnalyticsRepositoryUri', {});
});

test('empty project list creates nothing', () => {
  const t = synth([]);
  expect(Object.keys(t.findResources('AWS::ECR::Repository'))).toHaveLength(0);
  expect(Object.keys((t.toJSON() as any).Outputs ?? {})).toHaveLength(0);
});

test('push sid covers build and member roles, pull sid members only', () => {
  const t = synth(['payments'], {
    orgInfraAccountId: '222222222222',
    memberAccounts: { payments: ['666666666666', '777777777777'] },
  });
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  expect(repos).toHaveLength(1);
  const text = JSON.stringify(repos[0].Properties.RepositoryPolicyText);
  for (const action of ['BatchCheckLayerAvailability', 'InitiateLayerUpload', 'UploadLayerPart', 'CompleteLayerUpload', 'PutImage']) {
    expect(text).toContain(action);
  }
  expect(text).toContain('arn:aws:iam::222222222222:role/OrgForgeProjectPipelineRolePayments');
  expect(text).toContain('arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole');
  expect(text).toContain('arn:aws:iam::777777777777:role/OrgForgeMemberDeployRole');
  expect(text).toContain('BatchGetImage');
  expect(text).not.toContain('analytics');
});

test('no pull sid without member accounts', () => {
  const t = synth(['payments'], { orgInfraAccountId: '222222222222', memberAccounts: {} });
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  const text = JSON.stringify(repos[0].Properties.RepositoryPolicyText);
  expect(text).toContain('PutImage');
  expect(text).not.toContain('BatchGetImage');
});
