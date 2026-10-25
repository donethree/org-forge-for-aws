import type { runCommand } from './run-command.js';
import { describeStackOrNull } from './ensure-management-stack.js';

export interface ToolkitCfn {
  describeStacks(params: { StackName: string }): Promise<{ Stacks?: { StackName?: string }[] }>;
}
export interface EnsureCdkBootstrapInput {
  accountId: string;
  region: string;
  memberEnv: NodeJS.ProcessEnv;
  qualifier?: string;
  installationId?: string;
}

function redactEnvValues(text: string): string {
  return text.replace(/AWS_[A-Z_]+=\S+/g, '[redacted]');
}

/** Idempotent member CDK bootstrap. Member creds pass through to the child only. */
export async function ensureMemberCdkBootstrap(
  deps: { cfn: ToolkitCfn; run: typeof runCommand },
  input: EnsureCdkBootstrapInput,
): Promise<'created' | 'already-bootstrapped'> {
  const existing = await describeStackOrNull(deps.cfn, 'CDKToolkit');
  if (existing) return 'already-bootstrapped';
  try {
    await deps.run(
      'npx',
      ['cdk', 'bootstrap', `aws://${input.accountId}/${input.region}`, '--qualifier', input.qualifier ?? 'hnb659fds',
        ...(input.installationId ? ['--tags', `org-forge:installation=${input.installationId}`] : [])],
      { env: input.memberEnv, timeoutMs: 3_600_000 },
    );
  } catch (error) {
    throw new Error(`cdk bootstrap failed for account ${input.accountId}: ${redactEnvValues((error as Error)?.message ?? String(error))}`);
  }
  return 'created';
}
