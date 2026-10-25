import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ImagesStack } from '../lib/images/images-stack.js';

function synth(keys: string[], extra: Record<string, unknown> = {}) {
  const app = new App({ context: { '@aws-cdk/core:versionReporting': false } });
  const members = extra.memberAccounts as Record<string, string[]> | undefined;
  const builds = extra.buildRoleArns as Record<string, string[]> | undefined;
  const stack = new ImagesStack(app, 'I', {
    installationId: 'org-forge:111111111111:o-example',
    access: Object.fromEntries(keys.map((key) => [key, { buildRoleArns: builds?.[key] ?? [], runtimeRoleArns: [],
      memberRoleArns: (members?.[key] ?? []).map((account) => `arn:aws:iam::${account}:role/OrgForgeMemberDeployRole`) }])),
    env: { account: '444444444444', region: 'us-west-2' },
  });
  return Template.fromStack(stack);
}

test('per-project retained repos with lifecycle', () => {
  const t = synth(['payments', 'analytics']);
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  expect(repos).toHaveLength(2);
  const names = repos.map((r) => r.Properties.RepositoryName).sort();
  expect(names).toEqual(['org-forge/analytics-beb4ea28786d', 'org-forge/payments-74fa15a067d6']);
  for (const repo of repos) {
    expect(repo.DeletionPolicy).toBe('Retain');
    expect(repo.Properties.ImageTagMutability).toBe('IMMUTABLE');
    expect(JSON.stringify(repo.Properties)).not.toContain('KmsKey');
    expect(JSON.stringify(repo.Properties.LifecyclePolicy)).toContain('30');
  }
  expect(Object.values((t.toJSON() as any).Outputs)).toHaveLength(2);
});

test('empty project list creates nothing', () => {
  const t = synth([]);
  expect(Object.keys(t.findResources('AWS::ECR::Repository'))).toHaveLength(0);
  expect(Object.keys((t.toJSON() as any).Outputs ?? {})).toHaveLength(0);
});

test('push admission is org-infra account gated by build-role ARNs', () => {
  const t = synth(['payments'], {
    memberAccounts: { payments: ['666666666666', '777777777777'] },
    buildRoleArns: { payments: ['arn:aws:iam::222222222222:role/OrgForgeProjectBuildRolePaymentsBetaUsWest2'] },
  });
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  expect(repos).toHaveLength(1);
  const policy = JSON.stringify(repos[0].Properties.RepositoryPolicyText);
  for (const action of ['BatchCheckLayerAvailability', 'InitiateLayerUpload', 'UploadLayerPart', 'CompleteLayerUpload', 'PutImage', 'BatchGetImage']) {
    expect(policy).toContain(action);
  }
  expect(policy).toContain('aws:PrincipalArn');
  expect(policy).toContain('OrgForgeProjectBuildRolePaymentsBetaUsWest2');
  expect(policy).toContain('OrgForgeMemberDeployRole');
  // no bare cross-account role principals anywhere in the policy
  expect(policy).not.toMatch(/"Principal":\{"AWS":(?:\[)?"arn:aws:iam::\d{12}:role\//);
  expect(policy).not.toContain('OrgForgeProjectPipelineRolePayments');
  expect(policy).not.toContain('analytics');
});

test('pull admission uses member account roots with deploy-role conditions', () => {
  const t = synth(['payments'], {
    memberAccounts: { payments: ['666666666666', '777777777777'] },
    buildRoleArns: { payments: ['arn:aws:iam::222222222222:role/OrgForgeProjectBuildRolePaymentsBetaUsWest2'] },
  });
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  const statements = (repos[0].Properties.RepositoryPolicyText.Statement as any[])
    .filter((s) => (s.Action as string[]).includes('ecr:BatchGetImage'));
  expect(statements).toHaveLength(1);
  const text = JSON.stringify(statements[0]);
  expect(text).toContain('666666666666:root');
  expect(text).toContain('777777777777:root');
  expect(text).toContain('aws:PrincipalArn');
  expect(text).toContain('arn:aws:iam::666666666666:role/OrgForgeMemberDeployRole');
  expect(text).toContain('arn:aws:iam::777777777777:role/OrgForgeMemberDeployRole');
  expect(text).not.toContain('222222222222:root');
});

test('push-only: no pull sid without member accounts', () => {
  const t = synth(['payments'], { memberAccounts: {}, buildRoleArns: { payments: ['arn:aws:iam::222222222222:role/OrgForgeProjectBuildRolePaymentsBetaUsWest2'] } });
  const repos = Object.values(t.findResources('AWS::ECR::Repository')) as any[];
  const text = JSON.stringify(repos[0].Properties.RepositoryPolicyText);
  expect(text).toContain('PutImage');
  expect(text).toContain('aws:PrincipalArn');
  expect(text).not.toContain('BatchGetImage');
});

test('no consumers produces no empty repository policy', () => {
  const repos = Object.values(synth(['payments']).findResources('AWS::ECR::Repository')) as any[];
  expect(repos[0].Properties.RepositoryPolicyText).toBeUndefined();
});
