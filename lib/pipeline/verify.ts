import type { GeneratedConfig } from '../config/generate.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import type { OwnedStackSnapshot } from '../inventory/types.js';

/** Read-only native presence/definition gate. Live service inspection is separate. */
export async function verifyManifestStacks(deps: { readTarget(target: DeploymentTarget): Promise<OwnedStackSnapshot | null> }, manifest: DeploymentManifest): Promise<{ ok: boolean; failures: string[] }> {
  const failures: string[] = [];
  for (const target of manifest.targets) {
    try {
      const native = await deps.readTarget(target);
      if (target.action === 'delete') {
        if (native) throw new Error('assignment deletion is not complete');
        continue;
      }
      if (!native) throw new Error('expected native stack is missing');
      const arn = native.stackId.split(':');
      if (native.stackName !== target.stackName || arn[2] !== 'cloudformation' || arn[3] !== target.region || arn[4] !== target.accountId ||
          native.tags['org-forge:installation'] !== manifest.installationId) throw new Error('native ownership/account/region mismatch');
      if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(native.status)) throw new Error(`native status ${native.status}`);
      if (target.action === 'deactivate') for (const resource of Object.values(native.template.Resources)) {
        const properties = resource.Properties ?? {};
        if (resource.Type === 'AWS::Events::Rule' && properties.State !== 'DISABLED') throw new Error('dormant event rule is still active');
        if (resource.Type === 'AWS::IAM::Role' && JSON.stringify(properties.AssumeRolePolicyDocument).includes('"Allow"')) throw new Error('dormant role still permits assumption');
        if (resource.Type === 'AWS::IAM::Policy' && JSON.stringify(properties.PolicyDocument).includes('"Allow"')) throw new Error('dormant role policy still grants automation permissions');
        if (resource.Type === 'AWS::ECR::Repository' && properties.RepositoryPolicyText) throw new Error('dormant repository still has managed grants');
        if (resource.Type === 'AWS::CodePipeline::Pipeline') {
          const disabled = (properties.DisableInboundStageTransitions ?? []) as { StageName: string }[];
          if (((properties.Stages ?? []) as { Name: string }[]).some((s) => s.Name !== 'Source' && !disabled.some((d) => d.StageName === s.Name))) throw new Error('dormant pipeline still has an enabled inbound stage');
        }
      }
    } catch (error) { failures.push(`${target.key}: ${error instanceof Error ? error.message : error}`); }
  }
  return { ok: failures.length === 0, failures };
}

export interface VerifyDeps {
  assumeRole(accountId: string): Promise<void>;
  stackOutputs(stackName: string, region: string): Promise<{ outputs: Record<string, string>; status: string }>;
}
export interface VerifyInput {
  generated: GeneratedConfig;
  expectedStacks: string[];
}

/** Read-only readiness check: every account assumable, every expected stack successfully deployed. */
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
      const { status } = await deps.stackOutputs(stackName, input.generated.homeRegion);
      if (!['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(status)) {
        failures.push(`stack ${stackName} is not healthy: ${status || 'missing status'}`);
      }
    } catch (error) {
      failures.push(`stack ${stackName} unreadable: ${error instanceof Error ? error.message : error}`);
    }
  }
  return { ok: failures.length === 0, failures };
}
