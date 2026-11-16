import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetPipelineCommand, GetPipelineStateCommand, type CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { DescribeRuleCommand, DescribeEventBusCommand, ListTargetsByRuleCommand, type EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { BatchGetProjectsCommand, type CodeBuildClient } from '@aws-sdk/client-codebuild';
import { GetRepositoryCommand, type CodeCommitClient } from '@aws-sdk/client-codecommit';
import { DescribeKeyCommand, ListAliasesCommand, type KMSClient } from '@aws-sdk/client-kms';
import { DescribeRepositoriesCommand, GetRepositoryPolicyCommand, type ECRClient } from '@aws-sdk/client-ecr';
import type { ReadinessDeps } from './readiness.js';
import type { DeploymentTarget } from './deployment-manifest.js';
import { deploymentTargetSchema } from './deployment-target.js';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import { verifyManifestStacks } from './verify.js';
import { canonicalJson, INSPECTED_RESOURCE_TYPES, resolveNativeValue } from './readiness-template.js';
import { projectNativePipelineWiring, projectPipelineWiring, validatePipelineWiringContract } from './pipeline-wiring-contract.js';

export interface ReadinessClients {
  cfn: CloudFormationClient; codepipeline: CodePipelineClient; events: EventBridgeClient; codebuild: CodeBuildClient;
  codecommit: CodeCommitClient; kms: KMSClient; ecr: ECRClient;
}
interface FieldDifference { path: string; expectedType: string; actualType: string }
const valueType = (value: unknown) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
function firstDifference(actual: unknown, expected: unknown, path: string, opaque = false): FieldDifference | undefined {
  if (canonicalJson(actual) === canonicalJson(expected)) return;
  const configurationMap = path.endsWith('.configuration');
  if (!opaque && !configurationMap && Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) return { path: `${path}.length`, expectedType: 'number', actualType: 'number' };
    for (let index = 0; index < actual.length; index++) {
      const difference = firstDifference(actual[index], expected[index], `${path}[${index}]`);
      if (difference) return difference;
    }
  } else if (!opaque && actual && expected && typeof actual === 'object' && typeof expected === 'object' &&
      !Array.isArray(actual) && !Array.isArray(expected)) {
    const a = actual as Record<string, unknown>; const e = expected as Record<string, unknown>;
    for (const key of [...new Set([...Object.keys(a), ...Object.keys(e)])].sort()) {
      const child = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
      // Configuration values are opaque even when malformed as objects/arrays:
      // descending into their contents could expose sensitive text as a field path.
      const difference = firstDifference(Object.hasOwn(a, key) ? a[key] : undefined, Object.hasOwn(e, key) ? e[key] : undefined, child, configurationMap);
      if (difference) return difference;
    }
  }
  return { path, expectedType: valueType(expected), actualType: valueType(actual) };
}
const equal = (actual: unknown, expected: unknown, detail: string, diagnosticRoot?: string) => {
  if (canonicalJson(actual) !== canonicalJson(expected)) {
    const difference = diagnosticRoot ? firstDifference(actual, expected, diagnosticRoot) : undefined;
    // Field paths and types only: action configuration can contain sensitive values.
    throw new Error(detail + (difference
      ? ` at ${difference.path} (expected ${difference.expectedType}, actual ${difference.actualType}; values omitted)` : ''));
  }
};
/** The same pure comparison is used by readiness and read-only diagnostic tools. */
export function assertPipelineWiring(pipeline: unknown, nativeProperties: unknown, region: string): void {
  const actual = projectPipelineWiring(pipeline, region); const expected = projectNativePipelineWiring(nativeProperties, region);
  equal(actual, expected,
    'live pipeline source/artifact/role wiring differs from native definition', 'pipeline');
  validatePipelineWiringContract(actual);
}

export function createReadinessAdapter(input: { managementClient: CloudFormationClient; assumeAccount(accountId: string, region: string): Promise<ReadinessClients> }): ReadinessDeps {
  const cache = new Map<string, Promise<ReadinessClients>>();
  const member = (target: DeploymentTarget) => {
    const key = `${target.accountId}/${target.region}`;
    if (!cache.has(key)) cache.set(key, input.assumeAccount(target.accountId, target.region));
    return cache.get(key)!;
  };
  const readStack: ReadinessDeps['readStack'] = async (raw) => {
    const target = deploymentTargetSchema.parse(raw);
    return createInventoryReader(target.kind === 'management' ? input.managementClient : (await member(target)).cfn).readStack(target.stackName);
  };
  return { readStack, async inspectControlPlane(manifest) {
    const checks: { key: string; ok: boolean; detail: string }[] = [];
    for (const target of manifest.targets.filter((t) => t.kind === 'member' && t.action !== 'delete')) {
      try {
        const native = await readStack(target); if (!native) throw new Error('native stack disappeared during service inspection');
        const presence = await verifyManifestStacks({ async readTarget() { return native; } }, { ...manifest, targets: [target] });
        if (!presence.ok) throw new Error(presence.failures.join('; '));
        const resources = Object.entries(native.template.Resources);
        if (!resources.some(([, r]) => INSPECTED_RESOURCE_TYPES.has(r.Type))) continue;
        const clients = await member(target);
        const resolve = (value: unknown) => resolveNativeValue(value, target, native);
        for (const [id, resource] of resources) {
          if (!INSPECTED_RESOURCE_TYPES.has(resource.Type) && resource.Type !== 'AWS::Events::EventBus') continue;
          const p = resolve(resource.Properties ?? {}); const name = native.physicalIds[id];
          if (!name) throw new Error(`missing physical resource ID during inspection: ${id}`);
          if (resource.Type === 'AWS::CodePipeline::Pipeline') {
            const result = await clients.codepipeline.send(new GetPipelineCommand({ name }));
            assertPipelineWiring(result.pipeline, p, target.region);
            const state = await clients.codepipeline.send(new GetPipelineStateCommand({ name }));
            for (const stage of p.Stages.filter((s: any) => s.Name !== 'Source')) {
              const expected = !(p.DisableInboundStageTransitions ?? []).some((d: any) => d.StageName === stage.Name);
              if (state.stageStates?.find((s) => s.stageName === stage.Name)?.inboundTransitionState?.enabled !== expected) throw new Error('live pipeline stage transition state disagrees with lifecycle action');
            }
          }
          if (resource.Type === 'AWS::CodeBuild::Project') {
            const result = await clients.codebuild.send(new BatchGetProjectsCommand({ names: [name] }));
            const project = result.projects?.[0];
            if (result.projects?.length !== 1 || project?.name !== name || project.serviceRole !== p.ServiceRole || project.source?.type !== 'CODEPIPELINE' || project.artifacts?.type !== 'CODEPIPELINE') throw new Error('live CodeBuild role/source/artifact modes disagree');
            if (p.Environment?.EnvironmentVariables) equal((project.environment?.environmentVariables ?? []).map((v) => ({ Name: v.name, Value: v.value, Type: v.type ?? 'PLAINTEXT' })).sort((a, b) => a.Name!.localeCompare(b.Name!)),
              p.Environment.EnvironmentVariables.map((v: any) => ({ ...v, Type: v.Type ?? 'PLAINTEXT' })).sort((a: any, b: any) => a.Name.localeCompare(b.Name)), 'live CodeBuild deployment account/region environment differs');
          }
          if (resource.Type === 'AWS::Events::Rule') {
            const bus = p.EventBusName ?? 'default'; const params = { Name: name, EventBusName: bus };
            const rule = await clients.events.send(new DescribeRuleCommand(params));
            if (rule.Name !== name || rule.State !== (p.State ?? 'ENABLED')) throw new Error('live event rule lifecycle state differs');
            equal(JSON.parse(rule.EventPattern ?? 'null'), p.EventPattern, 'live event rule pattern differs');
            const targets: any[] = []; const seen = new Set<string>(); let token: string | undefined;
            do {
              const page = await clients.events.send(new ListTargetsByRuleCommand({ Rule: name, EventBusName: bus, ...(token ? { NextToken: token } : {}) }));
              targets.push(...(page.Targets ?? [])); token = page.NextToken;
              if (token && seen.has(token)) throw new Error('EventBridge repeated target pagination token'); if (token) seen.add(token);
            } while (token);
            const shape = (v: any) => ({ Id: v.Id, Arn: v.Arn, RoleArn: v.RoleArn });
            equal(targets.map(shape).sort((a, b) => a.Id.localeCompare(b.Id)), p.Targets.map(shape).sort((a: any, b: any) => a.Id.localeCompare(b.Id)), 'live event forwarding/receiving targets differ');
          }
          if (resource.Type === 'AWS::Events::EventBus') {
            const bus = await clients.events.send(new DescribeEventBusCommand({ Name: name }));
            if (bus.Name !== name || bus.Arn !== `arn:aws:events:${target.region}:${target.accountId}:event-bus/${name}`) throw new Error('live event bus identity differs');
            const expected = resources.filter(([, r]) => r.Type === 'AWS::Events::EventBusPolicy').map(([, r]) => resolve(r.Properties)).filter((p: any) => p.EventBusName === name)
              .map((p: any) => ({ Sid: p.StatementId, ...p.Statement }));
            const actual = JSON.parse(bus.Policy ?? '{"Statement":[]}').Statement;
            equal(actual, expected, 'live event bus admission policy differs');
          }
          if (resource.Type === 'AWS::KMS::Key') {
            const metadata = (await clients.kms.send(new DescribeKeyCommand({ KeyId: name }))).KeyMetadata;
            const arn = name.startsWith('arn:') ? name : `arn:aws:kms:${target.region}:${target.accountId}:key/${name}`;
            if (!metadata?.Enabled || metadata.KeyState !== 'Enabled' || metadata.KeyManager !== 'CUSTOMER' || metadata.Arn !== arn) throw new Error('live artifact key identity/state differs');
            const aliases: any[] = []; const seen = new Set<string>(); let marker: string | undefined;
            do {
              const page = await clients.kms.send(new ListAliasesCommand({ KeyId: name, ...(marker ? { Marker: marker } : {}) }));
              aliases.push(...(page.Aliases ?? [])); marker = page.Truncated ? page.NextMarker : undefined;
              if (page.Truncated && !marker || marker && seen.has(marker)) throw new Error('KMS alias pagination is incomplete/repeated'); if (marker) seen.add(marker);
            } while (marker);
            for (const [, alias] of resources.filter(([, r]) => r.Type === 'AWS::KMS::Alias')) {
              const expected = resolve(alias.Properties);
              if ((expected.TargetKeyId === name || expected.TargetKeyId === arn) && !aliases.some((a) => a.AliasName === expected.AliasName && a.TargetKeyId === metadata.KeyId)) throw new Error('live artifact key alias differs');
            }
          }
          if (resource.Type === 'AWS::CodeCommit::Repository') {
            const repo = (await clients.codecommit.send(new GetRepositoryCommand({ repositoryName: p.RepositoryName }))).repositoryMetadata;
            if (!repo || repo.repositoryName !== p.RepositoryName || repo.Arn !== `arn:aws:codecommit:${target.region}:${target.accountId}:${p.RepositoryName}`) throw new Error('live source repository differs');
          }
          if (resource.Type === 'AWS::ECR::Repository') {
            const repos = (await clients.ecr.send(new DescribeRepositoriesCommand({ repositoryNames: [p.RepositoryName] }))).repositories;
            const repo = repos?.[0];
            if (repos?.length !== 1 || !repo || repo.repositoryName !== p.RepositoryName || repo.repositoryArn !== `arn:aws:ecr:${target.region}:${target.accountId}:repository/${p.RepositoryName}` ||
                repo.imageTagMutability !== p.ImageTagMutability || repo.encryptionConfiguration?.encryptionType !== (p.EncryptionConfiguration?.EncryptionType ?? 'AES256')) throw new Error('live ECR repository identity/configuration differs');
            let policy: unknown;
            try { policy = JSON.parse((await clients.ecr.send(new GetRepositoryPolicyCommand({ repositoryName: p.RepositoryName }))).policyText ?? 'null'); }
            catch (error) { if (!p.RepositoryPolicyText && error instanceof Error && error.name === 'RepositoryPolicyNotFoundException') policy = undefined; else throw error; }
            equal(policy, p.RepositoryPolicyText, 'live ECR repository grants differ');
          }
        }
        checks.push({ key: target.key, ok: true, detail: 'control-plane definitions match read-only service configuration' });
      } catch (error) { checks.push({ key: target.key, ok: false, detail: error instanceof Error ? error.message : String(error) }); }
    }
    return checks;
  } };
}
