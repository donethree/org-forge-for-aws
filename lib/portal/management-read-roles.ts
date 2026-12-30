export const PORTAL_MANAGEMENT_READ_STACK = 'OrgForgePortalManagementRead';
export const PORTAL_ORGANIZATIONS_READER_ROLE = 'OrgForgePortalOrganizationsReader';
export const PORTAL_BILLING_METRICS_READER_ROLE = 'OrgForgePortalBillingMetricsReader';

/** Native, asset-free CloudFormation; bind the exact owned closed hosting role outputs. */
export function portalManagementReadRolesTemplate() {
  const rolePattern = '^arn:aws:iam::[0-9]{12}:role/(?:[A-Za-z0-9_+=.@-]+/)*[A-Za-z0-9_+=.@-]{1,64}$';
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Parameters: {
      PortalRuntimeRoleArn: {
        Type: 'String',
        Description: 'Verified PortalRuntimeRoleArn output of the owned OrgForgePortal regional stack.',
        AllowedPattern: rolePattern,
      },
      PortalPayerReaderExecutionRoleArn: {
        Type: 'String',
        Description: 'Verified distinct PortalPayerReaderExecutionRoleArn output of the owned OrgForgePortal regional stack.',
        AllowedPattern: rolePattern,
      },
    },
    Resources: {
      OrganizationsReader: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: PORTAL_ORGANIZATIONS_READER_ROLE,
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{
              Effect: 'Allow',
              Action: 'sts:AssumeRole',
              Principal: { AWS: { Ref: 'PortalRuntimeRoleArn' } },
            }],
          },
          Policies: [{
            PolicyName: 'ReadMemberAccounts',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: [{ Effect: 'Allow', Action: 'organizations:ListAccounts', Resource: '*' }],
            },
          }],
        },
      },
      BillingMetricsReader: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: PORTAL_BILLING_METRICS_READER_ROLE,
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{
              Effect: 'Allow',
              Action: 'sts:AssumeRole',
              Principal: { AWS: { Ref: 'PortalPayerReaderExecutionRoleArn' } },
            }],
          },
          Policies: [{
            PolicyName: 'ReadBillingMetrics',
            PolicyDocument: {
              Version: '2012-10-17',
              Statement: [{
                Effect: 'Allow',
                Action: 'cloudwatch:GetMetricStatistics',
                // This API has no resource- or namespace-level IAM scope.
                Resource: '*',
                Condition: { StringEquals: { 'aws:RequestedRegion': 'us-east-1' } },
              }],
            },
          }],
        },
      },
    },
    Outputs: {
      PortalOrganizationsReaderRoleArn: { Value: { 'Fn::GetAtt': ['OrganizationsReader', 'Arn'] } },
      PortalBillingMetricsReaderRoleArn: { Value: { 'Fn::GetAtt': ['BillingMetricsReader', 'Arn'] } },
    },
  };
}
