import { createRequire } from 'node:module';
import type { runProjectAccessFromHandoff } from './invocation.js';
import { PROJECT_ACCESS_BINDING_PARAMETER } from './runtime-binding.js';

export const PROJECT_ACCESS_TIMEOUT_SECONDS = 900;

type Transport = Omit<Parameters<typeof runProjectAccessFromHandoff>[1], 'write'>;
type Invoke = Transport['invoke'];
type Client<Command, Result> = { send(command: Command, options: { abortSignal: AbortSignal }): Promise<Result> };
interface SsmSdk {
  SSMClient: new (options: { region: string; maxAttempts: number }) => Client<object, {
    Parameter?: { Name?: string; Type?: string; Version?: number; Value?: string }; Version?: number;
  }>;
  GetParameterCommand: new (input: { Name: string; WithDecryption: false }) => object;
  PutParameterCommand: new (input: { Name: string; Type: 'String'; Tier: 'Standard'; Overwrite: false; Value: string }) => object;
}
interface LambdaSdk {
  LambdaClient: new (options: { region: string; maxAttempts: number }) => Client<object, Awaited<ReturnType<Invoke>>>;
  InvokeCommand: new (input: Parameters<Invoke>[0]) => object;
}

/** Run in Reconcile with original CodeBuild credentials, never the phase2 role session. */
export function createProjectAccessTransport(region: string, loadSdk: (id: string) => unknown = createRequire(import.meta.url)): Transport {
  const options = { region, maxAttempts: 1 };
  const parameterOptions = () => ({ abortSignal: AbortSignal.timeout(30_000) });
  let ssm: { sdk: SsmSdk; client: InstanceType<SsmSdk['SSMClient']> } | undefined;
  const openSsm = () => {
    if (!ssm) {
      const sdk = loadSdk('@aws-sdk/client-ssm') as SsmSdk;
      ssm = { sdk, client: new sdk.SSMClient(options) };
    }
    return ssm;
  };
  return {
    parameter: {
      async read() {
        const { sdk, client } = openSsm();
        const response = await client.send(new sdk.GetParameterCommand({ Name: PROJECT_ACCESS_BINDING_PARAMETER, WithDecryption: false }), parameterOptions())
          .catch((error: unknown) => {
            if (error instanceof Error && error.name === 'ParameterNotFound') return undefined;
            throw error;
          });
        if (response === undefined) return undefined;
        const { Name, Type, Version, Value } = response.Parameter ?? {};
        if (typeof Name !== 'string' || typeof Type !== 'string' || typeof Version !== 'number' || typeof Value !== 'string') {
          throw new Error('invalid project access binding parameter readback');
        }
        return { name: Name, type: Type, version: Version, value: Value };
      },
      async create(Value) {
        const { sdk, client } = openSsm();
        const response = await client.send(new sdk.PutParameterCommand({ Name: PROJECT_ACCESS_BINDING_PARAMETER,
          Type: 'String', Tier: 'Standard', Overwrite: false, Value }), parameterOptions());
        if (response.Version !== 1) throw new Error('project access binding parameter creation did not confirm version 1');
      },
    },
    async invoke(input) {
      const { LambdaClient, InvokeCommand } = loadSdk('@aws-sdk/client-lambda') as LambdaSdk;
      return new LambdaClient(options).send(new InvokeCommand(input), { abortSignal: AbortSignal.timeout((PROJECT_ACCESS_TIMEOUT_SECONDS + 30) * 1_000) });
    },
  };
}
