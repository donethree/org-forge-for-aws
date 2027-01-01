import { CloudFormationServiceException, CreateChangeSetCommand, DescribeStackEventsCommand, DescribeStackResourceCommand, DescribeStacksCommand,
  ExecuteChangeSetCommand, GetTemplateCommand, ListStackResourcesCommand, UpdateTerminationProtectionCommand,
  type CloudFormationClient, type StackEvent, type Stack, type StackResourceDetail } from '@aws-sdk/client-cloudformation';
import { AWSOrganizationsNotInUseException, CreateOrganizationCommand, DescribeOrganizationalUnitCommand, DescribeOrganizationCommand,
  ListRootsCommand, ListTagsForResourceCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import { inventoryFixture } from './inventory.js';
import type { CfnTemplate } from '../../lib/inventory/types.js';

export const rootStackName = 'OrgForgeBootstrapStack';
export const missingRoot = (name = rootStackName) => new CloudFormationServiceException({
  name: 'ValidationError', $fault: 'client', $metadata: { httpStatusCode: 400 }, message: `Stack with id ${name} does not exist`,
});

export const installation = inventoryFixture().installation;
const prefix = 'arn:aws:cloudformation:us-west-2:111111111111';
export const rootStackId = `${prefix}:stack/${rootStackName}/01234567-1234-1234-1234-0123456789ab`;
export const createdOrganization = { managementAccountId: '111111111111', organizationId: 'o-example', rootId: 'r-example' };
export const applicationsOuId = 'ou-example-abcd1234';
export const baseline = { version: 1, kind: 'organization-created', rootId: 'r-example' } as const;
export const revisionKey = 'org-forge:inventory-revision';

const OK = { $metadata: { httpStatusCode: 200 } };
const time = (n: number) => new Date(1_800_000_000_000 + n * 1000);

export function managementPreparationNative() {
  let exists = false;
  const commands: Array<{ name: string; input: unknown }> = [];
  const organization = { Id: 'o-example', MasterAccountId: '111111111111', FeatureSet: 'ALL' };
  const orgs = { async send(command: { input: unknown }) {
    commands.push({ name: command.constructor.name, input: command.input });
    if (command instanceof CreateOrganizationCommand && command.input.FeatureSet === 'ALL' && !exists) {
      exists = true;
      return { ...OK, Organization: organization };
    }
    if (command instanceof DescribeOrganizationCommand) {
      if (!exists) throw new AWSOrganizationsNotInUseException({ $metadata: { httpStatusCode: 400 }, message: 'not in use' });
      return { ...OK, Organization: organization };
    }
    if (command instanceof ListRootsCommand && exists) return { ...OK, Roots: [{ Id: 'r-example',
      PolicyTypes: [{ Type: 'SERVICE_CONTROL_POLICY', Status: 'ENABLED' }] }] };
    throw new Error(`unexpected management preparation command: ${command.constructor.name}`);
  } } as OrganizationsClient;
  const sts = { async send(command: unknown) {
    if (!(command instanceof GetCallerIdentityCommand)) throw new Error('unexpected management identity command');
    return { ...OK, Account: '111111111111' };
  } } as STSClient;
  return { commands, orgs, sts };
}

export function genesisNative() {
  const state = {
    live: false, protected: false, protectionWorks: true, status: 'CREATE_COMPLETE' as Stack['StackStatus'],
    stackId: rootStackId, changeSetStackId: rootStackId, getTemplateWorks: true, changedOnRead: false,
    duplicateStackAfterCreate: false, createTemplate: undefined as CfnTemplate | undefined,
    executeToken: undefined as string | undefined, submitted: undefined as CfnTemplate | undefined, applied: undefined as CfnTemplate | undefined,
    operations: [] as (string | undefined)[], eventOverride: undefined as ((events: StackEvent[]) => StackEvent[]) | undefined,
    ouId: applicationsOuId, liveRevision: undefined as string | undefined, outputsOuId: applicationsOuId,
    describeOuResource: (detail: StackResourceDetail): StackResourceDetail | undefined => detail,
    owner: installation.installationId, repeatEventsToken: false, commands: [] as Array<{ name: string; input: unknown }>,
  };
  let liveReads = 0;
  const events = (): StackEvent[] => {
    const root = { ResourceType: 'AWS::CloudFormation::Stack', LogicalResourceId: rootStackName, PhysicalResourceId: rootStackId };
    const ou = { ResourceType: 'AWS::Organizations::OrganizationalUnit', LogicalResourceId: 'ApplicationsOU', PhysicalResourceId: applicationsOuId };
    return ([
      { ...root, ResourceStatus: 'CREATE_COMPLETE', Timestamp: time(4) },
      { ...ou, ResourceStatus: 'CREATE_COMPLETE', Timestamp: time(3) },
      { ...ou, ResourceStatus: 'CREATE_IN_PROGRESS', Timestamp: time(2), ResourceProperties: JSON.stringify(state.createTemplate?.Resources.ApplicationsOU.Properties) },
      { ...root, ResourceStatus: 'CREATE_IN_PROGRESS', Timestamp: time(1) },
    ] as const).map((e, i) => ({ ...e, EventId: `create-${i}`, StackId: rootStackId, StackName: rootStackName, ClientRequestToken: state.executeToken }));
  };
  const cfn = { async send(command: { input: any }) {
    state.commands.push({ name: command.constructor.name, input: command.input });
    if (command instanceof DescribeStacksCommand) {
      if (!state.live) throw missingRoot();
      const stack = { StackId: state.stackId, StackName: rootStackName, StackStatus: state.status, CreationTime: time(0),
        LastUpdatedTime: state.status === 'UPDATE_COMPLETE' ? time(5) : state.changedOnRead && ++liveReads > 1 ? time(6) : undefined,
        EnableTerminationProtection: state.protected, Tags: [{ Key: 'org-forge:installation', Value: state.owner }],
        Outputs: [{ OutputKey: 'OrgInfraAccountId', OutputValue: '222222222222' }, { OutputKey: 'SourceAccountId', OutputValue: '333333333333' },
          { OutputKey: 'ApplicationsOuId', OutputValue: state.outputsOuId }, { OutputKey: 'RootId', OutputValue: 'r-example' },
          { OutputKey: 'InfrastructureOuId', OutputValue: 'ou-example-1234abcd' }],
      };
      return { ...OK, Stacks: state.duplicateStackAfterCreate ? [stack, stack] : [stack] };
    }
    if (command instanceof GetTemplateCommand) return { ...OK, TemplateBody: state.getTemplateWorks ? JSON.stringify(state.applied) : undefined };
    if (command instanceof CreateChangeSetCommand) {
      state.submitted = JSON.parse(command.input.TemplateBody!);
      state.operations.push(command.input.ChangeSetType);
      return { ...OK, Id: `${prefix}:changeSet/${command.input.ChangeSetName}/12345678-1234-1234-1234-0123456789ab`, StackId: state.changeSetStackId };
    }
    if (command instanceof ExecuteChangeSetCommand) {
      if (state.operations.at(-1) === 'CREATE') {
        state.executeToken = command.input.ClientRequestToken;
        state.createTemplate = structuredClone(state.submitted);
      }
      state.applied = structuredClone(state.submitted);
      state.live = true;
      return OK;
    }
    if (command instanceof UpdateTerminationProtectionCommand) {
      state.protected = state.protectionWorks;
      return { ...OK, StackId: rootStackId };
    }
    if (command instanceof ListStackResourcesCommand) return { ...OK, StackResourceSummaries: [
      { LogicalResourceId: 'ApplicationsOU', ResourceType: 'AWS::Organizations::OrganizationalUnit', ResourceStatus: 'CREATE_COMPLETE', PhysicalResourceId: state.ouId },
      { LogicalResourceId: 'OrgInfraAccount', ResourceType: 'AWS::Organizations::Account', ResourceStatus: 'CREATE_COMPLETE', PhysicalResourceId: '222222222222' },
      { LogicalResourceId: 'SourceAccount', ResourceType: 'AWS::Organizations::Account', ResourceStatus: 'CREATE_COMPLETE', PhysicalResourceId: '333333333333' },
    ] };
    if (command instanceof DescribeStackResourceCommand) return { ...OK, StackResourceDetail: state.describeOuResource({
      StackId: rootStackId, StackName: rootStackName, LogicalResourceId: 'ApplicationsOU', PhysicalResourceId: state.ouId,
      ResourceType: 'AWS::Organizations::OrganizationalUnit', ResourceStatus: 'CREATE_COMPLETE', LastUpdatedTimestamp: time(3),
    }) };
    if (command instanceof DescribeStackEventsCommand) {
      const rows = state.eventOverride?.(events()) ?? events();
      return command.input.NextToken === undefined ? { ...OK, StackEvents: rows.slice(0, 1), NextToken: rows.length > 1 ? 'older' : undefined }
        : { ...OK, StackEvents: rows.slice(1), NextToken: state.repeatEventsToken ? 'older' : undefined };
    }
    throw new Error(`unexpected native request: ${command.constructor.name}`);
  } } as CloudFormationClient;
  const organizations = { async send(command: { input: unknown }) {
    state.commands.push({ name: command.constructor.name, input: command.input });
    if (command instanceof DescribeOrganizationalUnitCommand) return { ...OK, OrganizationalUnit: {
      Id: state.ouId, Name: 'Applications', Arn: `arn:aws:organizations::111111111111:ou/o-example/${state.ouId}`,
    } };
    if (command instanceof ListTagsForResourceCommand) {
      const tags = state.applied?.Resources.ApplicationsOU.Properties?.Tags as { Key: string; Value: string }[] | undefined;
      return { ...OK, Tags: [{ Key: revisionKey, Value: state.liveRevision ?? tags?.find(t => t.Key === revisionKey)?.Value }] };
    }
    throw new Error(`unexpected native request: ${command.constructor.name}`);
  } } as OrganizationsClient;
  return { state, cfn, organizations };
}
