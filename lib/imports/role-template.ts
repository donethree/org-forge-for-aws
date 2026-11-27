import type { CfnTemplate } from '../inventory/types.js';
import { IMPORT_DEPLOYMENT_ROLE, importAccountIdSchema, memberEntryRoleName, type ImportBinding } from './contracts.js';

export function renderImportedRoleTemplate(binding: ImportBinding): CfnTemplate {
  const management = `arn:aws:iam::${importAccountIdSchema.parse(binding.managementAccountId)}`;
  const sso = ['OrganizationAdmin', 'BootstrapAdministrator'].flatMap((name) => ['', '*/'].map((path) =>
    `${management}:role/aws-reserved/sso.amazonaws.com/${path}AWSReservedSSO_${name}_${'?'.repeat(16)}`));
  return { Resources: { ImportedAccountAccessRole: { Type: 'AWS::IAM::Role', Properties: {
    RoleName: memberEntryRoleName('imported'), ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'],
    AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole',
      Principal: { AWS: `${management}:root` }, Condition: { ArnLike: { 'aws:PrincipalArn': [`${management}:role/${IMPORT_DEPLOYMENT_ROLE}`, ...sso] } },
    }] },
  } } }, Outputs: { ImportedAccountAccessRoleId: { Value: { 'Fn::GetAtt': ['ImportedAccountAccessRole', 'RoleId'] } } } };
}
