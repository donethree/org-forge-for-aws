import { z } from 'zod';

/** Bump deliberately when changing the protected fields or their semantics. */
export const PIPELINE_WIRING_CONTRACT_VERSION = 2;
const text = z.string().min(1);
const artifactSchema = z.object({ name: text });
const isCodeCommitSource = (type: { category?: string; owner?: string; provider?: string } | undefined) =>
  type?.category === 'Source' && type.owner === 'AWS' && type.provider === 'CodeCommit';
const actionSchema = z.object({
  name: text,
  actionTypeId: z.object({ category: text, owner: text, provider: text, version: text }),
  configuration: z.record(z.string(), z.string()),
  roleArn: text.optional(), namespace: text.optional(), region: text, runOrder: z.number().int().min(1),
  inputArtifacts: z.array(artifactSchema), outputArtifacts: z.array(artifactSchema),
}).superRefine((action, ctx) => {
  const { category, owner, provider } = action.actionTypeId;
  const required = isCodeCommitSource(action.actionTypeId) ? ['RepositoryName', 'BranchName']
    : owner === 'AWS' && category === 'Build' && provider === 'CodeBuild' ? ['ProjectName'] : [];
  for (const key of required) if (!Object.hasOwn(action.configuration, key) || !action.configuration[key]) {
    ctx.addIssue({ code: 'custom', path: ['configuration', key], message: 'required provider setting' });
  }
});
const contractSchema = z.object({
  name: text, roleArn: text, pipelineType: text, executionMode: text,
  artifactStore: z.object({ type: text, location: text, encryptionKey: z.object({ id: text, type: text }).optional() }),
  stages: z.array(z.object({ name: text, actions: z.array(actionSchema).min(1) })).min(1),
});
export type PipelineWiringContractV2 = z.infer<typeof contractSchema>;

function contractError(path: string, reason: string): never {
  throw new Error(`pipeline wiring contract v${PIPELINE_WIRING_CONTRACT_VERSION} ${reason} at ${path} (values omitted)`);
}

/** Validate after equality too: equally absent/malformed required fields are not success. */
export function validatePipelineWiringContract(value: unknown): PipelineWiringContractV2 {
  const result = contractSchema.safeParse(value);
  if (!result.success) {
    const path = result.error.issues[0].path.reduce<string>((p, key) =>
      typeof key === 'number' ? `${p}[${key}]` : `${p}[${JSON.stringify(String(key))}]`, 'pipeline');
    contractError(path, 'requires valid protected fields');
  }
  return result.data;
}

const object = (value: any): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
// Preserve malformed values for comparison/validation; never turn null into an omitted default.
const project = (value: any, fields: (v: Record<string, any>) => unknown): any => object(value) ? fields(value) : value;
const list = (value: any, item: (v: any, index: number) => unknown): any => Array.isArray(value) ? value.map(item) : value;
const omitted = (value: any, fallback: unknown) => value === undefined ? fallback : value;

function inactive(value: unknown, path: string, kind: 'list' | 'map' | 'scalar') {
  if (value === undefined || kind === 'list' && Array.isArray(value) && value.length === 0 ||
      kind === 'map' && object(value) && Object.keys(value).length === 0) return;
  contractError(path, 'does not support this execution feature (unsupported)');
}

/** Explicit projection, not a recursive metadata blacklist. Configuration is an exact data map. */
export function projectPipelineWiring(pipeline: unknown, region: string): unknown {
  if (!object(pipeline)) contractError('pipeline', 'requires an object');
  inactive(pipeline.artifactStores, 'pipeline.artifactStores', 'map');
  inactive(pipeline.triggers, 'pipeline.triggers', 'list');
  inactive(pipeline.variables, 'pipeline.variables', 'list');
  return {
    name: pipeline.name, roleArn: pipeline.roleArn,
    pipelineType: omitted(pipeline.pipelineType, 'V1'), executionMode: omitted(pipeline.executionMode, 'SUPERSEDED'),
    artifactStore: project(pipeline.artifactStore, (store) => ({ type: store.type, location: store.location,
      encryptionKey: project(store.encryptionKey, (key) => ({ id: key.id, type: key.type })) })),
    stages: list(pipeline.stages, (stage, stageIndex) => project(stage, (s) => {
      const stagePath = `pipeline.stages[${stageIndex}]`;
      for (const field of ['beforeEntry', 'onSuccess', 'onFailure']) inactive(s[field], `${stagePath}.${field}`, 'scalar');
      return { name: s.name, actions: list(s.actions, (action, actionIndex) => project(action, (a) => {
        const actionPath = `${stagePath}.actions[${actionIndex}]`;
        for (const field of ['commands', 'outputVariables', 'environmentVariables']) inactive(a[field], `${actionPath}.${field}`, 'list');
        inactive(a.timeoutInMinutes, `${actionPath}.timeoutInMinutes`, 'scalar');
        if (!isCodeCommitSource(a.actionTypeId)) inactive(a.namespace, `${actionPath}.namespace`, 'scalar');
        return { name: a.name,
          actionTypeId: project(a.actionTypeId, (type) => ({ category: type.category, owner: type.owner, provider: type.provider, version: type.version })),
          configuration: omitted(a.configuration, {}), roleArn: a.roleArn, namespace: a.namespace,
          region: omitted(a.region, region), runOrder: omitted(a.runOrder, 1),
          inputArtifacts: list(omitted(a.inputArtifacts, []), (v) => project(v, (artifact) => ({ name: artifact.name }))),
          outputArtifacts: list(omitted(a.outputArtifacts, []), (v) => project(v, (artifact) => ({ name: artifact.name }))),
        };
      })) };
    })),
  };
}

/** Map resolved CloudFormation names to the same contract; no SDK/service calls here. */
export function projectNativePipelineWiring(properties: unknown, region: string): unknown {
  if (!object(properties)) contractError('pipeline', 'requires native properties');
  const p = properties;
  const configuration = (value: unknown) => object(value) ? Object.fromEntries(Object.entries(value)
    .map(([key, v]) => [key, typeof v === 'boolean' ? String(v) : v])) : value;
  const artifact = (value: unknown) => project(value, (v) => ({ name: v.Name }));
  return projectPipelineWiring({
    name: p.Name, roleArn: p.RoleArn, pipelineType: p.PipelineType, executionMode: p.ExecutionMode,
    artifactStores: p.ArtifactStores, triggers: p.Triggers, variables: p.Variables,
    artifactStore: project(p.ArtifactStore, (store) => ({ type: store.Type, location: store.Location,
      encryptionKey: project(store.EncryptionKey, (key) => ({ id: key.Id, type: key.Type })) })),
    stages: list(p.Stages, (stage) => project(stage, (s) => ({ name: s.Name,
      beforeEntry: s.BeforeEntry, onSuccess: s.OnSuccess, onFailure: s.OnFailure,
      actions: list(s.Actions, (action) => project(action, (a) => ({ name: a.Name,
        actionTypeId: project(a.ActionTypeId, (type) => ({ category: type.Category, owner: type.Owner, provider: type.Provider, version: type.Version })),
        configuration: configuration(a.Configuration), roleArn: a.RoleArn, region: a.Region, runOrder: a.RunOrder,
        inputArtifacts: list(a.InputArtifacts, artifact), outputArtifacts: list(a.OutputArtifacts, artifact),
        commands: a.Commands, outputVariables: a.OutputVariables, environmentVariables: a.EnvironmentVariables,
        namespace: a.Namespace, timeoutInMinutes: a.TimeoutInMinutes,
      }))) }))),
  }, region);
}
