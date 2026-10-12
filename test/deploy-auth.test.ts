import { expect, test } from 'vitest';
import { deploymentRoleArn, pipelineCredentials } from '../lib/pipeline/deploy-auth.js';

test('profile selects ini credentials, absence selects default chain', () => {
  expect(pipelineCredentials('management')).toBeTruthy();
  expect(pipelineCredentials()).toBeUndefined();
});

test('deployment role ARN is deterministic', () => {
  expect(deploymentRoleArn('111111111111')).toBe('arn:aws:iam::111111111111:role/OrgForgeDeploymentRole');
});
