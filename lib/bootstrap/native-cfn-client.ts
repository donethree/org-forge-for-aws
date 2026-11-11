import { CreateChangeSetCommand, DescribeStacksCommand, ExecuteChangeSetCommand, GetTemplateCommand, UpdateTerminationProtectionCommand,
  type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { CfnClient } from './ensure-management-stack.js';
import { waitForCloudFormation } from './change-sets.js';

/** Importable native client boundary shared with the management bootstrap. */
export function createNativeCfnClient(client: CloudFormationClient, options: {
  mapError?: (error: unknown, action: string) => Error;
  waitFor?: typeof waitForCloudFormation;
} = {}): CfnClient {
  const invoke = async <T>(action: string, call: () => Promise<T>): Promise<T> => {
    try { return await call(); }
    catch (error) { throw options.mapError ? options.mapError(error, action) : error; }
  };
  return {
    getTemplate: (params) => invoke('get management template', async () => {
      const out = await client.send(new GetTemplateCommand({ ...params, TemplateStage: 'Original' }));
      return { TemplateBody: out.TemplateBody };
    }),
    describeStacks: (params) => invoke('describe management stack', async () => {
      const out = await client.send(new DescribeStacksCommand(params));
      return { Stacks: out.Stacks };
    }),
    createChangeSet: (params) => invoke('create management change set', () => client.send(new CreateChangeSetCommand(params as never))),
    executeChangeSet: (params) => invoke('execute management change set', () => client.send(new ExecuteChangeSetCommand(params as never))),
    updateTerminationProtection: (params) => invoke('enable native root termination protection', () => client.send(new UpdateTerminationProtectionCommand(params))),
    waitFor: (state, params) => (options.waitFor ?? waitForCloudFormation)(client, state, params),
  };
}
