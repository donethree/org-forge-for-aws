import { App } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { expect, test } from 'vitest';
import fixture from './fixtures/provider-permissions.json' with { type: 'json' };
import { MANAGEMENT_OPERATION_REQUIREMENTS, managementPermissionStatements } from '../lib/bootstrap/deployment-permissions.js';
import { createInventoryReader } from '../lib/inventory/cfn-adapter.js';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { OrganizationsClient } from '@aws-sdk/client-organizations';
import { listSsoDelegatedAccounts } from '../lib/bootstrap/sso-delegation.js';
import { OrgForgeBillingStack } from '../lib/management/org-forge-billing-stack.js';
import { createReadyChangeSet } from '../lib/bootstrap/change-sets.js';

const ACCOUNT = '111111111111';
function resolve(value: any): any {
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    if (value.Ref === 'AWS::Partition') return 'aws';
    if (value['Fn::Join']) return value['Fn::Join'][1].map(resolve).join(value['Fn::Join'][0]);
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]));
  }
  return value;
}
function statements(_identity = true): any[] {
  return resolve(managementPermissionStatements({ partition: 'aws', accountId: ACCOUNT, region: 'us-west-2' }).map((s) => s.toStatementJson()));
}
const list = (value: string | string[]) => Array.isArray(value) ? value : [value];
function matches(pattern: string, value: string) {
  return new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(value);
}
function allows(policy: any[], action: string, resource: string, context: Record<string, string> = {}) {
  return policy.some((s) => s.Effect === 'Allow' && list(s.Action).some((a) => matches(a, action)) &&
    list(s.Resource).some((r) => matches(r, resource)) && Object.entries(s.Condition ?? {}).every(([operator, values]) =>
      operator === 'StringEquals' && Object.entries(values as Record<string, string>).every(([key, value]) => context[key] === value)));
}
const sso = ['arn:aws:sso:::instance/ssoins-1234567890123456', 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456'];

test('management policy builder covers published PermissionSet and Assignment provider lifecycle permissions', () => {
  const policy = statements();
  for (const [kind, handlers] of Object.entries({ permissionSet: fixture.permissionSet, assignment: fixture.assignment })) {
    for (const [handler, actions] of Object.entries(handlers)) for (const action of actions) {
      for (const resource of sso) expect(allows(policy, action, resource), `${kind}.${handler} ${action} ${resource}`).toBe(true);
    }
  }
  for (const action of ['sso:CreateAccountAssignment', 'sso:DeleteAccountAssignment', 'sso:ListAccountAssignments']) {
    expect(allows(policy, action, `arn:aws:sso:::account/${ACCOUNT}`)).toBe(true);
    expect(allows(policy, action, 'arn:aws:sso:::account/999999999999')).toBe(true);
  }
});

test('permission-set updates permit provider boundary-removal cleanup without granting boundary creation or broader resource access', () => {
  const policy = statements();
  const action = 'sso:DeletePermissionsBoundaryFromPermissionSet';
  expect(allows(policy, action, sso[1])).toBe(true);
  for (const resource of ['*', `arn:aws:sso:::account/${ACCOUNT}`, `arn:aws:iam::${ACCOUNT}:role/UnrelatedRole`]) {
    expect(allows(policy, action, resource), resource).toBe(false);
  }
  expect(allows(policy, 'sso:PutPermissionsBoundaryToPermissionSet', sso[1])).toBe(false);
});

test('reserved management provisioning paths work while unrelated roles and providers cannot be mutated', () => {
  const policy = statements();
  for (const action of fixture.managementProvisioning.roles) {
    expect(allows(policy, action, `arn:aws:iam::${ACCOUNT}:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_OrganizationAdmin_abc`), action).toBe(true);
    expect(allows(policy, action, `arn:aws:iam::${ACCOUNT}:role/UnrelatedRole`), action).toBe(false);
    expect(allows(policy, action, 'arn:aws:iam::999999999999:role/aws-reserved/sso.amazonaws.com/us-west-2/AWSReservedSSO_Admin_abc'), action).toBe(false);
  }
  for (const action of fixture.managementProvisioning.saml) {
    expect(allows(policy, action, `arn:aws:iam::${ACCOUNT}:saml-provider/AWSSSO_abc_DO_NOT_DELETE`)).toBe(true);
    expect(allows(policy, action, `arn:aws:iam::${ACCOUNT}:saml-provider/CorporateIdP`)).toBe(false);
  }
  for (const action of fixture.managementProvisioning.lists) expect(allows(policy, action, '*')).toBe(true);
  expect(allows(policy, 'iam:PassRole', `arn:aws:iam::${ACCOUNT}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Admin_abc`, { 'iam:PassedToService': 'lambda.amazonaws.com' })).toBe(false);
});

test('current topology and budget provider contracts are authorized at their real resource types', () => {
  const policy = statements();
  for (const actions of Object.values(fixture.organizationProviders)) for (const action of actions) {
    expect(allows(policy, action, '*'), action).toBe(true);
  }
  for (const action of fixture.budgetProvider) {
    const resource = action.startsWith('billing:') ? `arn:aws:billing::${ACCOUNT}:billingview/primary`
      : `arn:aws:budgets::${ACCOUNT}:budget/orgforgemonthly-100-cents-6ed9f8d9b56b`;
    expect(allows(policy, action, resource), action).toBe(true);
    expect(allows(policy, action, resource.replace(ACCOUNT, '999999999999')), action).toBe(false);
  }
  for (const action of Object.keys(fixture.excludedOptionalOperations).filter((a) => !a.includes('/'))) {
    expect(allows(policy, action, sso[1]), `unsupported ${action}`).toBe(false);
  }
});

test('assignment cleanup cannot delete native inventory, foreign stacks or stacks in another region/account', () => {
  const policy = statements(false);
  expect(allows(policy, 'cloudformation:DeleteStack', `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/OrgForgeAccessAssignmentsStack/id`)).toBe(true);
  for (const name of ['OrgForgeBootstrapStack', 'OrgForgeFoundationStack', 'OrgForgeProjectPaymentsStack', 'UnrelatedStack']) {
    expect(allows(policy, 'cloudformation:DeleteStack', `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/${name}/id`), name).toBe(false);
  }
  expect(allows(policy, 'cloudformation:DeleteStack', `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/OrgForgeAccessAssignmentsStack/id`)).toBe(false);
  expect(allows(policy, 'sso:DeleteAccountAssignment', sso[0])).toBe(true);
  expect(allows(policy, 'cloudformation:ListStacks', '*')).toBe(true);
  expect(allows(policy, 'sso:ListInstances', '*')).toBe(true);
  expect(allows(policy, 'organizations:ListDelegatedAdministrators', '*')).toBe(true);
});

test('recorded native-reader SDK calls match effective role permissions and concrete stack scope', async () => {
  const calls: any[] = [];
  const client = { async send(command: any) {
    calls.push(command);
    switch (command.constructor.name) {
      case 'ListStacksCommand': return { StackSummaries: [{ StackName: 'OrgForgeBootstrapStack', StackStatus: 'CREATE_COMPLETE' }] };
      case 'DescribeStacksCommand': return { Stacks: [{ StackName: 'OrgForgeBootstrapStack', StackId: `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/OrgForgeBootstrapStack/id`,
        StackStatus: 'CREATE_COMPLETE', Tags: [{ Key: 'org-forge:installation', Value: 'installation' }] }] };
      case 'GetTemplateCommand': return { TemplateBody: '{"Resources":{}}' };
      case 'ListStackResourcesCommand': return { StackResourceSummaries: [] };
      default: throw new Error(`unexpected ${command.constructor.name}`);
    }
  } } as unknown as CloudFormationClient;
  const reader = createInventoryReader(client);
  await reader.listOwnedStackNames('installation');
  await reader.readStack('OrgForgeBootstrapStack');
  const policy = statements();
  for (const command of calls) {
    const action = `cloudformation:${command.constructor.name.replace(/Command$/, '')}`;
    const resource = action === 'cloudformation:ListStacks' ? '*' : `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/OrgForgeBootstrapStack/id`;
    expect(allows(policy, action, resource), action).toBe(true);
  }
  const delegationCalls: any[] = [];
  await listSsoDelegatedAccounts({ async send(command: any) {
    delegationCalls.push(command); return { DelegatedAdministrators: [] };
  } } as unknown as OrganizationsClient);
  for (const command of delegationCalls) {
    expect(allows(policy, `organizations:${command.constructor.name.replace(/Command$/, '')}`, '*')).toBe(true);
    expect(command.input.ServicePrincipal).toBe('sso.amazonaws.com');
  }
});

test('actual tagged native change-set request has every required authorization in its stack scope', async () => {
  const requests: Record<string, any>[] = [];
  await createReadyChangeSet({ describeStacks: async () => ({ Stacks: [] }),
    createChangeSet: async (request) => { requests.push(request); }, waitFor: async () => {}, executeChangeSet: async () => {},
  }, { stackName: 'OrgForgeProjectPaymentsStack', changeSetType: 'CREATE', templateBody: '{"Resources":{}}',
    tags: { 'org-forge:installation': `org-forge:${ACCOUNT}:o-example` } });
  expect(requests).toHaveLength(1);
  const request = requests[0];
  expect(request.Tags).toEqual([{ Key: 'org-forge:installation', Value: `org-forge:${ACCOUNT}:o-example` }]);
  expect(request.RoleARN).toBeUndefined(); // No PassRole dependency without an execution role.
  const policy = statements();
  for (const action of ['cloudformation:CreateChangeSet', ...fixture.taggedChangeSetDependencies]) {
    const resource = `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/${request.StackName}/id`;
    expect(allows(policy, action, resource), action).toBe(true);
    expect(allows(policy, action, resource.replace(ACCOUNT, '999999999999')), action).toBe(false);
    expect(allows(policy, action, resource.replace('us-west-2', 'eu-west-1')), action).toBe(false);
    expect(allows(policy, action, resource.replace(request.StackName, 'UnrelatedStack')), action).toBe(false);
  }
});

test('production operation contract is immutable and contains no blanket IAM or account-closure grant', () => {
  expect(Object.isFrozen(MANAGEMENT_OPERATION_REQUIREMENTS)).toBe(true);
  for (const actions of Object.values(MANAGEMENT_OPERATION_REQUIREMENTS)) expect(Object.isFrozen(actions)).toBe(true);
  for (const statement of statements()) {
    expect(list(statement.Action)).not.toContain('iam:*');
    expect(list(statement.Action)).not.toContain('organizations:CloseAccount');
  }
});

test('native change-set and budget operations match real resource scopes, not unrelated accounts or regions', () => {
  const policy = statements();
  for (const action of ['cloudformation:GetTemplate', 'cloudformation:ListStackResources', 'cloudformation:DescribeStacks',
    'cloudformation:DescribeStackEvents', 'cloudformation:CreateChangeSet', 'cloudformation:DescribeChangeSet',
    'cloudformation:ExecuteChangeSet', 'cloudformation:DeleteChangeSet']) {
    expect(allows(policy, action, `arn:aws:cloudformation:us-west-2:${ACCOUNT}:stack/OrgForgeBootstrapStack/id`), action).toBe(true);
    expect(allows(policy, action, `arn:aws:cloudformation:eu-west-1:${ACCOUNT}:stack/OrgForgeBootstrapStack/id`), action).toBe(false);
    expect(allows(policy, action, 'arn:aws:cloudformation:us-west-2:999999999999:stack/OrgForgeBootstrapStack/id'), action).toBe(false);
  }
  const stack = new OrgForgeBillingStack(new App({ autoSynth: false }), 'Billing', {
    alertEmails: ['billing@example.com'], thresholdsUsd: [1, 1.25, 10, 25],
  });
  const budgets = stack.node.findAll().filter((n): n is CfnBudget => n instanceof CfnBudget);
  for (const budget of budgets) for (const action of ['budgets:ViewBudget', 'budgets:ModifyBudget', 'budgets:TagResource', 'budgets:UntagResource', 'budgets:ListTagsForResource']) {
    const name = (budget.budget as CfnBudget.BudgetDataProperty).budgetName;
    expect(allows(policy, action, `arn:aws:budgets::${ACCOUNT}:budget/${name}`), `${action} ${name}`).toBe(true);
    expect(allows(policy, action, `arn:aws:budgets::999999999999:budget/${name}`), action).toBe(false);
    expect(allows(policy, action, `arn:aws:budgets::${ACCOUNT}:budget/CorporateBudget`), action).toBe(false);
  }
  expect(allows(policy, 'sts:AssumeRole', 'arn:aws:iam::222222222222:role/OrganizationAccountAccessRole')).toBe(true);
  expect(allows(policy, 'sts:AssumeRole', 'arn:aws:iam::222222222222:role/UnrelatedAdministrator')).toBe(false);
});
