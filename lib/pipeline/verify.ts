import type { GeneratedConfig } from '../config/generate.js';

export interface VerifyDeps {
  assumeRole(accountId: string): Promise<void>;
  stackOutputs(stackName: string, region: string): Promise<Record<string, string>>;
}
export interface VerifyInput {
  generated: GeneratedConfig;
  expectedStacks: string[];
}

/** Read-only readiness check: every account assumable, every expected stack reporting outputs. */
export async function verifyOrganization(deps: VerifyDeps, input: VerifyInput): Promise<{ ok: boolean; failures: string[] }> {
  const failures: string[] = [];
  const accountIds = new Set<string>([
    input.generated.accountIds.orgInfra,
    input.generated.accountIds.source,
    ...(input.generated.accountIds.dns ? [input.generated.accountIds.dns] : []),
    ...(input.generated.accountIds.images ? [input.generated.accountIds.images] : []),
    ...Object.values(input.generated.accountIds.projects ?? {}).flatMap((envs) => Object.values(envs)),
  ]);
  for (const accountId of accountIds) {
    if (!accountId) continue;
    try {
      await deps.assumeRole(accountId);
    } catch (error) {
      failures.push(`account ${accountId} role not assumable: ${error instanceof Error ? error.message : error}`);
    }
  }
  for (const stackName of input.expectedStacks) {
    try {
      const outputs = await deps.stackOutputs(stackName, input.generated.homeRegion);
      if (Object.keys(outputs).length === 0) {
        failures.push(`stack ${stackName} reports no outputs`);
      }
    } catch (error) {
      failures.push(`stack ${stackName} unreadable: ${error instanceof Error ? error.message : error}`);
    }
  }
  return { ok: failures.length === 0, failures };
}
