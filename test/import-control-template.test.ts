import { expect, test } from 'vitest';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { OrgForgeImportControlStack, importControlStackPolicy } from '../lib/management/org-forge-import-control-stack.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };

test('the management template installs the restricted capability without invoking it', () => {
  const template = Template.fromStack(new OrgForgeImportControlStack(new App(), 'Control', binding));
  template.resourceCountIs('AWS::Lambda::Function', 1);
  template.resourceCountIs('AWS::Lambda::Alias', 1);
  template.resourceCountIs('AWS::CloudFormation::StackSet', 0);
  expect(Object.values(template.toJSON().Resources as Record<string, { Type: string }>).every((r) => !r.Type.startsWith('Custom::'))).toBe(true);
  template.hasResourceProperties('AWS::IAM::Role', { RoleName: 'OrgForgeImportDeploymentRole',
    AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole',
      Principal: { AWS: 'arn:aws:iam::222222222222:root' }, Condition: { ArnEquals: { 'aws:PrincipalArn': 'arn:aws:iam::222222222222:role/OrgForgeImportBuildRole' } } }] } });
  expect(importControlStackPolicy).toEqual({ Statement: [{ Effect: 'Deny', Action: 'Update:*', Principal: '*', Resource: '*' }] });
});
