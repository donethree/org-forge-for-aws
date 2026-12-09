import { expect, test, vi } from 'vitest';
import { CloudFormationClient, CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand, ListStacksCommand } from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, DescribeOrganizationCommand, ListOrganizationalUnitsForParentCommand, ListParentsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { createImportAwsAdapter } from '../lib/imports/aws-adapter.js';
import { createImportStack } from '../lib/imports/native-stack-create.js';
import { nativeContext } from './fixtures/native-context.js';

const stackName = 'OrgForgeImportOu-legacy';
const stackId = 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeImportOu-legacy/abc';
const template = { Resources: { ImportedOu: { Type: 'AWS::Organizations::OrganizationalUnit' } } };
const tags = { 'org-forge:import-installation': 'org-forge:111111111111:o-example123' };
function setup() {
  let token: string | undefined;
  let original = JSON.stringify(template);
  const cfn = new CloudFormationClient({ region: 'us-west-2' });
  const send = vi.spyOn(cfn, 'send').mockImplementation(async (cmd: any) => {
    if (cmd instanceof CreateChangeSetCommand) { token = cmd.input.ChangeSetName; return {}; }
    if (cmd instanceof DescribeChangeSetCommand) {
      if (!token || token !== cmd.input.ChangeSetName) throw Object.assign(new Error('absent'), { name: 'ChangeSetNotFound' });
      return { StackId: stackId, ChangeSetName: token, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
        Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) };
    }
    if (cmd instanceof GetTemplateCommand) return { TemplateBody: original };
    if (cmd instanceof ExecuteChangeSetCommand) return {};
    throw new Error('unexpected command');
  });
  return { cfn, send, replaceTemplate: (t: string) => { original = t; } };
}

test('a create interrupted before execution resumes the same exact change set', async () => {
  const { cfn, send } = setup();
  const input = { stackName, accountId: '111111111111', region: 'us-west-2', template, tags };
  await expect(createImportStack(cfn, input, async () => { throw new Error('interrupted'); })).rejects.toThrow('interrupted');
  await createImportStack(cfn, { ...input, pendingStackId: stackId }, async () => {});
  expect(send.mock.calls.filter(([command]) => command instanceof CreateChangeSetCommand)).toHaveLength(1);
  expect(send.mock.calls.filter(([command]) => command instanceof ExecuteChangeSetCommand)).toHaveLength(1);
});

test('a pending create with a different template never executes', async () => {
  const { cfn, send, replaceTemplate } = setup();
  const input = { stackName, accountId: '111111111111', region: 'us-west-2', template, tags };
  await expect(createImportStack(cfn, input, async () => { throw new Error('interrupted'); })).rejects.toThrow('interrupted');
  replaceTemplate('{}');
  await expect(createImportStack(cfn, { ...input, pendingStackId: stackId }, async () => {})).rejects.toThrow(/template differs/);
  expect(send.mock.calls.filter(([command]) => command instanceof ExecuteChangeSetCommand)).toHaveLength(0);
});

test.each(['unrelated', 'legacy-pending', 'dual'])('native qualification checks receipts before any write (%s)', async (mode) => {
  const { context } = nativeContext();
  const inventory = context.inventory;
  const binding = { ...inventory.manifest.installation, orgInfraAccountId: inventory.accounts['foundation/org-infra'].accountId! };
  const rootId = 'r-abcd';
  Object.assign(inventory.stacks.OrgForgeBootstrapStack.outputs, { RootId: rootId, InfrastructureOuId: 'ou-abcd-11111111', ApplicationsOuId: 'ou-abcd-22222222' });
  inventory.stacks.OrgForgeBootstrapStack.physicalIds.ApplicationsOU = 'ou-abcd-22222222';
  const cfn = new CloudFormationClient({ region: binding.homeRegion });
  const send = vi.spyOn(cfn, 'send').mockImplementation(async (cmd: any) => {
    if (cmd instanceof ListStacksCommand) return { StackSummaries: [
      { StackName: 'OrgForgeImportOu-incomplete', StackStatus: 'REVIEW_IN_PROGRESS' },
      { StackName: 'OrgForgeImportOu-foreign', StackStatus: 'CREATE_COMPLETE' },
    ] };
    if (cmd instanceof DescribeStacksCommand && cmd.input.StackName === 'OrgForgeImportOu-foreign') return { Stacks: [{ Tags: [] }] };
    if (cmd instanceof DescribeStacksCommand) {
      const name = cmd.input.StackName;
      if ((mode !== 'unrelated' && name === 'OrgForgeImportOu-legacy') || (mode === 'dual' && name === 'OrgForgeImportAccess-Receipt-legacy')) {
        return { Stacks: [{ StackStatus: 'REVIEW_IN_PROGRESS', StackName: name, StackId: stackId }] };
      }
      throw Object.assign(new Error(`Stack ${name} does not exist`), { name: 'ValidationError' });
    }
    throw new Error('unexpected template read');
  });
  const orgs = new OrganizationsClient({ region: 'us-east-1' });
  vi.spyOn(orgs, 'send').mockImplementation(async (cmd: any) => {
    if (cmd instanceof DescribeOrganizationCommand) return { Organization: { Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' } };
    if (cmd instanceof DescribeAccountCommand) return { Account: { Id: cmd.input.AccountId, State: 'ACTIVE', JoinedMethod: 'INVITED', Name: 'Legacy' } };
    if (cmd instanceof ListParentsCommand) return { Parents: [{ Id: rootId }] };
    if (cmd instanceof ListOrganizationalUnitsForParentCommand) return { OrganizationalUnits: [] };
    throw new Error('unexpected Organizations command');
  });
  const deps = createImportAwsAdapter({ binding, inventory, rootId, cfn, orgs, orgInfraCfn: cfn, sso: new SSOAdminClient({ region: binding.homeRegion }),
    member: () => { throw new Error('unexpected member access'); }, setup: async () => { throw new Error('unexpected setup'); } });
  const qualify = deps.qualify({ accountId: '123456789012', key: 'legacy', ouName: 'Legacy' });
  if (mode === 'unrelated') await expect(qualify).resolves.toMatchObject({ destination: { kind: 'create', ouName: 'Legacy' } });
  else await expect(qualify).rejects.toThrow(mode === 'dual' ? /dual native/ : /legacy import creation is pending/);
  expect(send.mock.calls.some(([cmd]) => cmd instanceof GetTemplateCommand)).toBe(false);
  expect(send.mock.calls.some(([cmd]) => cmd instanceof CreateChangeSetCommand || cmd instanceof ExecuteChangeSetCommand)).toBe(false);
});
