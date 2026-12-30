import { DescribeStacksCommand, GetTemplateCommand, ListStackResourcesCommand, ListStacksCommand } from '@aws-sdk/client-cloudformation';
import { DescribeAccountCommand, DescribeOrganizationCommand } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import { vi } from 'vitest';
import type { OwnedStackSnapshot } from '../../lib/inventory/types.js';
import type { PortalNativeClients } from '../../lib/portal/native-evidence.js';
import { portalNativeFixture } from './portal-native.js';

export function closedFoundationFixture() {
  const { config, snapshots, member, options } = portalNativeFixture();
  const { installation, orgInfraAccountId } = options;
  config.portal = { enabled: true, allowedCountries: ['US'] };
  const cfn = (stacks: Record<string, OwnedStackSnapshot>) => ({ send: vi.fn(async (command: unknown) => {
    if (command instanceof ListStacksCommand) return { StackSummaries: Object.values(stacks).map((stack) => ({
      StackId: stack.stackId, StackName: stack.stackName, StackStatus: stack.status,
    })) };
    if (!(command instanceof DescribeStacksCommand || command instanceof GetTemplateCommand || command instanceof ListStackResourcesCommand)) {
      throw new Error('unexpected fixture CloudFormation command');
    }
    const stack = Object.values(stacks).find((s) => s.stackId === command.input.StackName || s.stackName === command.input.StackName);
    if (!stack) throw Object.assign(new Error('stack does not exist'), { name: 'ValidationError' });
    if (command instanceof DescribeStacksCommand) return { Stacks: [{
      StackId: stack.stackId, StackName: stack.stackName, StackStatus: stack.status,
      Outputs: Object.entries(stack.outputs).map(([OutputKey, OutputValue]) => ({ OutputKey, OutputValue })),
      Tags: Object.entries(stack.tags).map(([Key, Value]) => ({ Key, Value })),
    }] };
    if (command instanceof GetTemplateCommand) return { TemplateBody: JSON.stringify(stack.template) };
    return { StackResourceSummaries: Object.entries(stack.physicalIds).map(([LogicalResourceId, PhysicalResourceId]) => ({
      LogicalResourceId, PhysicalResourceId, ResourceType: stack.template.Resources[LogicalResourceId].Type,
    })) };
  }) });
  const { managementAccountId, organizationId } = installation;
  const senders = {
    managementSts: { send: vi.fn(async (command: unknown) => {
      if (!(command instanceof GetCallerIdentityCommand)) throw new Error('unexpected fixture STS command');
      return { Account: managementAccountId };
    }) },
    organizations: { send: vi.fn(async (command: unknown) => {
      if (command instanceof DescribeOrganizationCommand) return { Organization: {
        Id: organizationId, MasterAccountId: managementAccountId, Arn: `arn:aws:organizations::${managementAccountId}:organization/${organizationId}`,
      } };
      if (command instanceof DescribeAccountCommand) return { Account: { Id: command.input.AccountId, State: 'ACTIVE' } };
      throw new Error('unexpected fixture Organizations command');
    }) },
    managementCfn: cfn(snapshots), orgInfraCfn: cfn(member),
  };
  return { config, installation, orgInfraAccountId, senders, clients: senders as unknown as PortalNativeClients };
}
