import { describe, expect, it } from 'vitest';
import { portalManagementReadRolesTemplate } from '../lib/portal/management-read-roles.js';

describe('native portal management reader', () => {
  it('separates Organizations and payer CloudWatch permissions behind exact, independent trusts', () => {
    const template = portalManagementReadRolesTemplate();
    expect(template.Resources).toEqual({
      OrganizationsReader: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: 'OrgForgePortalOrganizationsReader',
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: { Ref: 'PortalRuntimeRoleArn' } } }],
          },
          Policies: [{ PolicyName: 'ReadMemberAccounts', PolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'organizations:ListAccounts', Resource: '*' }],
          } }],
        },
      },
      BillingMetricsReader: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: 'OrgForgePortalBillingMetricsReader',
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: { Ref: 'PortalPayerReaderExecutionRoleArn' } } }],
          },
          Policies: [{ PolicyName: 'ReadBillingMetrics', PolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Action: 'cloudwatch:GetMetricStatistics', Resource: '*', Condition: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } } }],
          } }],
        },
      },
    });
    expect(template.Outputs).toEqual({
      PortalOrganizationsReaderRoleArn: { Value: { 'Fn::GetAtt': ['OrganizationsReader', 'Arn'] } },
      PortalBillingMetricsReaderRoleArn: { Value: { 'Fn::GetAtt': ['BillingMetricsReader', 'Arn'] } },
    });
    const parameter = template.Parameters.PortalRuntimeRoleArn;
    expect(parameter.Type).toBe('String');
    expect(parameter).not.toHaveProperty('Default');
    const pattern = new RegExp(parameter.AllowedPattern);
    expect('arn:aws:iam::111122223333:role/path/OrgForgePortalRuntime').toMatch(pattern);
    for (const invalid of ['*', 'arn:aws:iam::111122223333:root', 'arn:aws:iam::111122223333:role/*',
      'arn:aws:sts::111122223333:assumed-role/OrgForgePortalRuntime/session']) {
      expect(invalid).not.toMatch(pattern);
    }
  });
});
