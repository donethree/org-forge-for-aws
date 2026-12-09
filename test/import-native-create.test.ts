import { expect, test, vi } from 'vitest';
import { CloudFormationClient, CreateChangeSetCommand, DescribeChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand, ListStacksCommand } from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, DescribeOrganizationCommand, ListOrganizationalUnitsForParentCommand, ListParentsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { createImportAwsAdapter } from '../lib/imports/aws-adapter.js';
import { createImportStack } from '../lib/imports/native-stack-create.js';
import { importSharedReceiptStackName, renderSharedImportReceipt } from '../lib/imports/inventory.js';
import { templateFingerprint } from '../lib/inventory/manifest.js';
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

test.each(['unrelated', 'legacy-pending', 'dual', 'shared-pending-changed', 'shared-pending-exact'])('native qualification checks receipts before any write (%s)', async (mode) => {
  const { context } = nativeContext();
  const inventory = context.inventory;
  const binding = { ...inventory.manifest.installation, orgInfraAccountId: inventory.accounts['foundation/org-infra'].accountId! };
  const rootId = 'r-abcd';
  Object.assign(inventory.stacks.OrgForgeBootstrapStack.outputs, { RootId: rootId, InfrastructureOuId: 'ou-abcd-11111111', ApplicationsOuId: 'ou-abcd-22222222' });
  inventory.stacks.OrgForgeBootstrapStack.physicalIds.ApplicationsOU = 'ou-abcd-22222222';
  const accountId = '123456789012', key = 'legacy', ouId = 'ou-abcd-87654321', pendingName = importSharedReceiptStackName(key);
  const pendingId = `arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${pendingName}/abc`;
  const pendingTemplate = renderSharedImportReceipt({ version: 2, kind: 'imported', phase: 'registered', installationId: binding.installationId,
    accountId, key, ouId, rootId, ouName: 'Legacy', owner: { kind: 'external' } });
  const pendingTags = { 'org-forge:import-installation': binding.installationId, 'org-forge:import-key': key, 'org-forge:import-account': accountId };
  const changeSetName = `org-forge-import-${templateFingerprint({ Resources: {}, Metadata: { desired: pendingTemplate, tags: pendingTags } })}`;
  const cfn = new CloudFormationClient({ region: binding.homeRegion });
  const send = vi.spyOn(cfn, 'send').mockImplementation(async (cmd: any) => {
    if (cmd instanceof ListStacksCommand) return { StackSummaries: [
      { StackName: 'OrgForgeImportOu-incomplete', StackStatus: 'REVIEW_IN_PROGRESS' },
      { StackName: 'OrgForgeImportOu-foreign', StackStatus: 'CREATE_COMPLETE' },
    ] };
    if (cmd instanceof DescribeStacksCommand && cmd.input.StackName === 'OrgForgeImportOu-foreign') return { Stacks: [{ Tags: [] }] };
    if (cmd instanceof DescribeStacksCommand) {
      const name = cmd.input.StackName;
      if ((['legacy-pending', 'dual'].includes(mode) && name === 'OrgForgeImportOu-legacy') || (mode === 'dual' && name === pendingName)) {
        return { Stacks: [{ StackStatus: 'REVIEW_IN_PROGRESS', StackName: name, StackId: stackId }] };
      }
      if (mode.startsWith('shared-pending') && name === pendingName) return { Stacks: [{ StackName: pendingName, StackId: pendingId, StackStatus: 'REVIEW_IN_PROGRESS' }] };
      throw Object.assign(new Error(`Stack ${name} does not exist`), { name: 'ValidationError' });
    }
    if (cmd instanceof DescribeChangeSetCommand && cmd.input.StackName === pendingId && cmd.input.ChangeSetName === changeSetName) {
      return { StackId: pendingId, ChangeSetName: changeSetName, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
        Tags: Object.entries(pendingTags).map(([Key, Value]) => ({ Key, Value })) };
    }
    if (cmd instanceof GetTemplateCommand && cmd.input.StackName === pendingId && cmd.input.ChangeSetName === changeSetName) {
      return { TemplateBody: JSON.stringify(pendingTemplate) };
    }
    throw new Error('unexpected template read');
  });
  const orgs = new OrganizationsClient({ region: 'us-east-1' });
  vi.spyOn(orgs, 'send').mockImplementation(async (cmd: any) => {
    if (cmd instanceof DescribeOrganizationCommand) return { Organization: { Id: binding.organizationId, MasterAccountId: binding.managementAccountId, FeatureSet: 'ALL' } };
    if (cmd instanceof DescribeAccountCommand) return { Account: { Id: cmd.input.AccountId, State: 'ACTIVE', JoinedMethod: 'INVITED', Name: 'Legacy' } };
    if (cmd instanceof ListParentsCommand) return { Parents: [{ Id: rootId }] };
    if (cmd instanceof ListOrganizationalUnitsForParentCommand) return { OrganizationalUnits: mode.startsWith('shared-pending') ? [{ Id: ouId, Name: 'Legacy' }] : [] };
    throw new Error('unexpected Organizations command');
  });
  const deps = createImportAwsAdapter({ binding, inventory, rootId, cfn, orgs, orgInfraCfn: cfn, sso: new SSOAdminClient({ region: binding.homeRegion }),
    member: () => { throw new Error('unexpected member access'); }, setup: async () => { throw new Error('unexpected setup'); } });
  const qualify = deps.qualify({ accountId, key, ouName: mode === 'shared-pending-changed' ? 'Other unused name' : 'Legacy' });
  if (mode === 'unrelated') await expect(qualify).resolves.toMatchObject({ destination: { kind: 'create', ouName: 'Legacy' } });
  else if (mode === 'shared-pending-exact') await expect(qualify).resolves.toMatchObject({ destination: { kind: 'reuse', placement: { ouId } } });
  else await expect(qualify).rejects.toThrow(mode === 'dual' ? /dual native/ : mode === 'legacy-pending' ? /legacy import creation is pending/ : /pending shared import/i);
  expect(send.mock.calls.some(([cmd]) => cmd instanceof GetTemplateCommand)).toBe(mode === 'shared-pending-exact');
  expect(send.mock.calls.some(([cmd]) => cmd instanceof CreateChangeSetCommand || cmd instanceof ExecuteChangeSetCommand)).toBe(false);
});
