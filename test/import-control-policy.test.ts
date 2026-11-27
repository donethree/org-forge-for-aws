import { expect, test } from 'vitest';
import { importControlPolicy } from '../lib/imports/control-policy.js';
import { renderImportedRoleTemplate } from '../lib/imports/role-template.js';

const binding = { installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  organizationId: 'o-example123', homeRegion: 'us-west-2', orgInfraAccountId: '222222222222' };

test('fixed template grants admin only to the approved management principal patterns', () => {
  const template = renderImportedRoleTemplate(binding);
  expect(template.Parameters).toBeUndefined();
  expect(template.Resources).toEqual({ ImportedAccountAccessRole: { Type: 'AWS::IAM::Role', Properties: {
    RoleName: 'OrgForgeImportedAccountAccessRole', ManagedPolicyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'],
    AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole',
      Principal: { AWS: 'arn:aws:iam::111111111111:root' }, Condition: { ArnLike: { 'aws:PrincipalArn': [
        'arn:aws:iam::111111111111:role/OrgForgeImportDeploymentRole',
        'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_OrganizationAdmin_????????????????',
        'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_OrganizationAdmin_????????????????',
        'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_BootstrapAdministrator_????????????????',
        'arn:aws:iam::111111111111:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_BootstrapAdministrator_????????????????',
      ] } } }] },
  } } });
  expect(template.Outputs).toEqual({ ImportedAccountAccessRoleId: { Value: { 'Fn::GetAtt': ['ImportedAccountAccessRole', 'RoleId'] } } });
});

test('setup and instance credentials have separate authorities', () => {
  const { activation, deployment } = importControlPolicy(binding);
  const actions = (statements: typeof activation) => statements.flatMap((s) => s.actions);
  expect(actions(activation)).toContain('cloudformation:ActivateOrganizationsAccess');
  expect(actions(activation)).not.toContain('cloudformation:CreateStackInstances');
  expect(actions(activation)).not.toContain('sts:AssumeRole');
  for (const action of ['cloudformation:ActivateOrganizationsAccess', 'cloudformation:CreateStackSet',
    'cloudformation:UpdateStackSet', 'organizations:InviteAccountToOrganization', 'organizations:CloseAccount', 'iam:PassRole']) {
    expect(actions(deployment)).not.toContain(action);
  }
  const create = deployment.find((s) => s.effect !== 'Deny' && s.actions.includes('cloudformation:CreateStackInstances'));
  expect(create?.resources).toContain('arn:aws:cloudformation:us-west-2:111111111111:stackset/OrgForgeImportedAccountAccess:*');
  expect(create?.resources).not.toContain('*');
  expect(create?.resources).toContain('arn:aws:cloudformation:us-west-2::type/resource/AWS-IAM-Role');
  expect(create?.conditions).toMatchObject({ 'ForAllValues:StringEquals': { 'cloudformation:TargetRegion': ['us-west-2'] } });
});

test('move authorization covers the account, source root, and destination OU', () => {
  const { deployment } = importControlPolicy(binding);
  const grant = deployment.find((p) => p.actions.includes('organizations:MoveAccount'));
  expect(grant?.resources).toEqual(expect.arrayContaining(['arn:aws:organizations::111111111111:account/o-example123/*',
    'arn:aws:organizations::111111111111:root/o-example123/*', 'arn:aws:organizations::111111111111:ou/o-example123/*']));
  expect(grant?.resources).not.toContain('*');
  expect(deployment.filter((p) => p.actions.includes('organizations:ListParents')).flatMap((p) => p.resources))
    .toContain('arn:aws:organizations::111111111111:ou/o-example123/*');
});

test('assignment writes require the installed Identity Center binding and exclude management', () => {
  const { activation, deployment } = importControlPolicy(binding);
  const writes = deployment.filter((s) => s.actions.includes('sso:CreateAccountAssignment'));
  expect(writes).toEqual(expect.arrayContaining([
    expect.objectContaining({ resources: expect.arrayContaining(['arn:aws:sso:::instance/${aws:PrincipalTag/org-forge:import-sso-instance}',
      'arn:aws:sso:::permissionSet/${aws:PrincipalTag/org-forge:import-sso-instance}/${aws:PrincipalTag/org-forge:import-sso-admin-set}',
      'arn:aws:sso:::permissionSet/${aws:PrincipalTag/org-forge:import-sso-instance}/${aws:PrincipalTag/org-forge:import-sso-debug-set}']) }),
    expect.objectContaining({ effect: 'Deny', resources: ['arn:aws:sso:::account/111111111111'] }),
  ]));
  expect(writes.flatMap((s) => s.resources)).not.toContain('arn:aws:sso:::permissionSet/*/*');
  expect(deployment.some((s) => s.actions.includes('iam:TagRole'))).toBe(false);
  expect(activation.find((s) => s.actions.includes('iam:TagRole'))?.resources).toEqual(['arn:aws:iam::111111111111:role/OrgForgeImportDeploymentRole']);
});
