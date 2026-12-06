import { expect, test, vi } from 'vitest';
import { createProjectAccessTransport } from '../lib/project-access/transport.js';

const name = '/org-forge/project-access/v1/binding';
const arn = 'arn:aws:lambda:us-west-2:222222222222:function:OrgForgeProjectAccess:18';

function sdk() {
  class GetParameterCommand { constructor(readonly input: unknown) {} }
  class PutParameterCommand { constructor(readonly input: unknown) {} }
  class InvokeCommand { constructor(readonly input: unknown) {} }
  const ssm = vi.fn<(command: GetParameterCommand | PutParameterCommand) => Promise<unknown>>();
  const lambda = vi.fn<(command: InvokeCommand) => Promise<unknown>>();
  const SSMClient = vi.fn(class { send = ssm; });
  const LambdaClient = vi.fn(class { send = lambda; });
  const load = vi.fn((id: string) => {
    if (id === '@aws-sdk/client-ssm') return { SSMClient, GetParameterCommand, PutParameterCommand };
    if (id === '@aws-sdk/client-lambda') return { LambdaClient, InvokeCommand };
    throw new Error(`unexpected SDK module ${id}`);
  });
  return { ssm, lambda, SSMClient, LambdaClient, load, GetParameterCommand, PutParameterCommand, InvokeCommand };
}

test('Reconcile reads and creates only the fixed parameter, without overwriting or SDK write retries', async () => {
  const aws = sdk();
  const { parameter } = createProjectAccessTransport('us-west-2', aws.load);
  expect(aws.load).not.toHaveBeenCalled();
  aws.ssm.mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'ParameterNotFound' }));
  await expect(parameter.read()).resolves.toBeUndefined();
  aws.ssm.mockResolvedValueOnce({ Version: 1 }).mockResolvedValueOnce({ Parameter: { Name: name, Type: 'String', Version: 1, Value: 'record' } });
  await parameter.create('record');
  await expect(parameter.read()).resolves.toEqual({ name, type: 'String', version: 1, value: 'record' });
  expect(aws.ssm.mock.calls.map(([command]) => [command.constructor, command.input])).toEqual([
    [aws.GetParameterCommand, { Name: name, WithDecryption: false }],
    [aws.PutParameterCommand, { Name: name, Type: 'String', Tier: 'Standard', Overwrite: false, Value: 'record' }],
    [aws.GetParameterCommand, { Name: name, WithDecryption: false }],
  ]);
  expect(aws.SSMClient).toHaveBeenCalledExactlyOnceWith({ region: 'us-west-2', maxAttempts: 1 });
  expect(aws.LambdaClient).not.toHaveBeenCalled();
});

test('an omitted parameter or denied read is not confirmed absence', async () => {
  const aws = sdk();
  const { parameter } = createProjectAccessTransport('us-west-2', aws.load);
  aws.ssm.mockResolvedValueOnce({}).mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }));
  await expect(parameter.read()).rejects.toThrow(/parameter readback/i);
  await expect(parameter.read()).rejects.toThrow('denied');
});

test('an indeterminate create response aborts instead of reporting a successful write', async () => {
  const aws = sdk();
  const { parameter } = createProjectAccessTransport('us-west-2', aws.load);
  aws.ssm.mockResolvedValueOnce({});
  await expect(parameter.create('record')).rejects.toThrow(/parameter creation/i);
  expect(aws.ssm).toHaveBeenCalledOnce();
});

test('transport sends one synchronous qualified invoke with SDK retries disabled', async () => {
  const aws = sdk();
  const { invoke } = createProjectAccessTransport('us-west-2', aws.load);
  const payload = Buffer.from('{}');
  const response = { StatusCode: 200, ExecutedVersion: '18', Payload: payload };
  aws.lambda.mockResolvedValue(response);
  await expect(invoke({ FunctionName: arn, InvocationType: 'RequestResponse', Payload: payload })).resolves.toEqual(response);
  expect(aws.lambda.mock.calls.map(([command]) => [command.constructor, command.input])).toEqual([
    [aws.InvokeCommand, { FunctionName: arn, InvocationType: 'RequestResponse', Payload: payload }],
  ]);
  expect(aws.LambdaClient).toHaveBeenCalledExactlyOnceWith({ region: 'us-west-2', maxAttempts: 1 });
  expect(aws.SSMClient).not.toHaveBeenCalled();
});
