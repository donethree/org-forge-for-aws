import { expect, test } from 'vitest';
import { permissionSetArnsFromOutputs, permissionSetOutputKey, groupOutputKey } from '../lib/access/permission-set-outputs.js';
import { resolveGroupIds } from '../lib/access/deploy-access.js';

test('decodes serialized CloudFormation outputs into logical permission-set names', () => {
  const outputs = JSON.parse(JSON.stringify({ [permissionSetOutputKey('OrganizationAdmin')]: 'arn:owned', Unrelated: 'value' }));
  expect(permissionSetArnsFromOutputs(['OrganizationAdmin'], outputs)).toEqual({ OrganizationAdmin: 'arn:owned' });
  expect(() => permissionSetArnsFromOutputs(['OrganizationAdmin'], {})).toThrow(/OrganizationAdmin/);
  expect(() => permissionSetArnsFromOutputs(['OrganizationAdmin'], { OrganizationAdmin: 'arn:raw-name' })).toThrow();
});

test('hashed group and permission-set output contracts disambiguate normalized names', () => {
  expect(groupOutputKey('team-a')).not.toBe(groupOutputKey('team_a'));
  expect(permissionSetOutputKey('Read-Only')).not.toBe(permissionSetOutputKey('Read_Only'));
  expect(permissionSetOutputKey('Read-Only')).toMatch(/^PermissionSetReadOnly[a-f0-9]{16}Arn$/);
  expect(resolveGroupIds(['team-a', 'team_a'], { [groupOutputKey('team-a')]: 'g-1', [groupOutputKey('team_a')]: 'g-2' }))
    .toEqual({ 'team-a': 'g-1', team_a: 'g-2' });
});
