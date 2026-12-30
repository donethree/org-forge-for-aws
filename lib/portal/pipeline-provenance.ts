import { createHash } from 'node:crypto';
import { BatchGetBuildsCommand, type Build, type CodeBuildClient } from '@aws-sdk/client-codebuild';
import {
  GetPipelineCommand, GetPipelineExecutionCommand, GetPipelineStateCommand, ListActionExecutionsCommand,
  type ActionDeclaration, type ActionExecutionDetail, type ActionTypeId, type ArtifactDetail,
  type CodePipelineClient, type PipelineDeclaration,
} from '@aws-sdk/client-codepipeline';
import { z } from 'zod';
import { canonicalJson } from '../pipeline/readiness-template.js';
import { verifyPortalDeployInput, type PortalDeployArtifactReader, type VerifiedPortalDeployInput } from './deploy-input.js';
import { assertPortalArtifactDigest, portalReleaseCoordinatesSchema, portalReleaseRevisionSchema } from './release.js';

const PIPELINE = 'OrgForgeOrganizationPipeline';
const MAX_ACTIONS = 100;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const projectName = /^[A-Za-z0-9][A-Za-z0-9_-]{1,149}$/;
const label = /^[A-Za-z0-9_@-]{1,100}$/;

const executionPinSchema = portalReleaseCoordinatesSchema.extend({
  pipelineArn: z.string().max(256),
  pipelineVersion: z.number().int().positive(),
  pipelineExecutionId: z.string().regex(uuid),
  approvedGraphSha256: z.string().regex(/^[a-f0-9]{64}$/),
  approvedRevision: portalReleaseRevisionSchema,
});
const deployPinSchema = executionPinSchema.extend({ currentDeployBuildArn: z.string().max(256) });
const bindingsPinSchema = executionPinSchema.extend({ currentBindingsBuildArn: z.string().max(256) });

/** Privileged pins, not candidate config, artifact claims, or environment variables. The graph digest is SHA-256
 * over UTF-8 canonicalJson(PipelineDeclaration) with array order preserved, independently authorized for this version. */
export type PortalPipelineProvenancePin = z.infer<typeof deployPinSchema>;
/** The active Bindings ARN is authenticated independently; a Deploy ARN is not a Bindings pin. */
export type PortalBindingsPipelineProvenancePin = z.infer<typeof bindingsPinSchema>;
export type PortalPipelineProvenanceClients = Readonly<{
  /** Trusted senders bound independently to the org-infra account and home Region. No endpoint/credential discovery here. */
  pipeline: Pick<CodePipelineClient, 'send'>;
  build: Pick<CodeBuildClient, 'send'>;
}>;

type Location = Readonly<{ bucket: string; key: string }>;
type Route = Readonly<Location & { artifactName: string; actionExecutionId: string }>;
type Attempt = Readonly<{ actionExecutionId: string; buildArn: string }>;
type ProducerRoute = Readonly<Route & { producerBuildArn: string }>;
type CommonRouting = Readonly<Pick<z.infer<typeof executionPinSchema>,
  'installationId' | 'orgInfraAccountId' | 'homeRegion' | 'pipelineArn' | 'pipelineVersion' | 'pipelineExecutionId' | 'approvedRevision'> & {
  actualInputRevision: string;
  source: Route;
  build: ProducerRoute;
}>;
export type PortalPipelineProvenance = Readonly<CommonRouting & {
  kind: 'pipeline-routing-only';
  bindings: ProducerRoute;
  deploy: Attempt;
}>;
export type PortalBindingsPipelineProvenance = Readonly<CommonRouting & {
  kind: 'bindings-routing-only';
  bindings: Attempt;
}>;

type Denial = 'scope' | 'execution' | 'historical-graph' | 'action-history' | 'source' | 'artifact-routing' | 'build-readback' |
  'current-deploy' | 'current-bindings' | 'producer-content' | 'native-read';
class EvidenceDenied extends Error {
  constructor(reason: Denial) { super(`portal pipeline provenance: ${reason}`); }
}
function requireEvidence(value: unknown, reason: Denial): asserts value {
  if (!value) throw new EvidenceDenied(reason);
}
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}
function normalizeBuildId(value: string | undefined, arnPrefix: string, project: string): string | undefined {
  if (typeof value !== 'string') return;
  const id = value.startsWith(arnPrefix) ? value.slice(arnPrefix.length) : value;
  const idPrefix = `${project}:`;
  const suffix = id.slice(idPrefix.length);
  if (id.startsWith(idPrefix) && suffix.length === 36 && uuid.test(suffix)) return id;
}
const emptyList = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
const noAttempt = (value: number | undefined) => value === undefined || value === 0;
const ok = (response: { $metadata?: { httpStatusCode?: number } } | undefined) => response?.$metadata?.httpStatusCode === 200;

type Action = { name: string; stage: string; stageIndex: number; order: number; spec: ActionDeclaration; inputs: string[]; outputs: string[] };
const before = (a: Action, b: Action) => a.stageIndex < b.stageIndex || (a.stageIndex === b.stageIndex && a.order < b.order);
const exactLabels = (actual: string[], expected: string[]) => actual.length === expected.length && expected.every((name) => actual.includes(name));
const isType = (type: ActionTypeId | undefined, category: string, provider: string) =>
  type?.category === category && type.provider === provider && type.owner === 'AWS' && type.version === '1';

function artifactNames(rows: ActionDeclaration['inputArtifacts']): string[] {
  if (rows === undefined) return [];
  requireEvidence(Array.isArray(rows), 'historical-graph');
  const names = new Set<string>();
  for (const row of rows) {
    requireEvidence(matches(row?.name, label) && !names.has(row.name), 'historical-graph');
    names.add(row.name);
  }
  return [...names];
}

function inspectGraph(graph: PipelineDeclaration, pin: z.infer<typeof executionPinSchema>) {
  const rolePrefix = `arn:aws:iam::${pin.orgInfraAccountId}:role/`;
  const localRole = (arn: string | undefined) => typeof arn === 'string' && arn.startsWith(rolePrefix) && arn.length > rolePrefix.length;
  const bucket = graph.artifactStore?.location;
  requireEvidence(graph.name === PIPELINE && graph.version === pin.pipelineVersion && graph.pipelineType === 'V2' && graph.executionMode === 'QUEUED' &&
    localRole(graph.roleArn) && graph.artifactStore?.type === 'S3' && matches(bucket, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/) &&
    graph.artifactStores === undefined && Array.isArray(graph.stages) && graph.stages.length <= MAX_ACTIONS, 'historical-graph');

  const actions = new Map<string, Action>();
  const stages = new Map<string, number>();
  const producers = new Map<string, Action>();
  for (const [stageIndex, stage] of graph.stages.entries()) {
    requireEvidence(matches(stage?.name, label) && !stages.has(stage.name) && Array.isArray(stage.actions) && stage.actions.length > 0 &&
      actions.size + stage.actions.length <= MAX_ACTIONS && emptyList(stage.blockers) && stage.beforeEntry === undefined &&
      stage.onFailure === undefined && stage.onSuccess === undefined, 'historical-graph');
    stages.set(stage.name, stageIndex);
    for (const spec of stage.actions) {
      const order = spec?.runOrder === undefined ? 1 : spec.runOrder;
      requireEvidence(matches(spec?.name, label) && !actions.has(spec.name) && Number.isSafeInteger(order) && order > 0 &&
        (spec.region === undefined || spec.region === pin.homeRegion) && (spec.roleArn === undefined || localRole(spec.roleArn)), 'historical-graph');
      const action: Action = { name: spec.name, stage: stage.name, stageIndex, order, spec,
        inputs: artifactNames(spec.inputArtifacts), outputs: artifactNames(spec.outputArtifacts) };
      actions.set(action.name, action);
      for (const name of action.outputs) {
        requireEvidence(!producers.has(name), 'historical-graph');
        producers.set(name, action);
      }
    }
  }
  const sources = [...actions.values()].filter(({ spec }) => spec.actionTypeId?.category === 'Source');
  const [source] = sources;
  const approval = actions.get('ApproveFoundation');
  const reconcile = actions.get('Reconcile');
  const imports = actions.get('ImportAccounts');
  const build = actions.get('PortalBuild');
  const bindings = actions.get('PortalBindings');
  const deploy = actions.get('PortalDeploy');
  requireEvidence(sources.length === 1 && source.stageIndex === 0 && source.stage === 'Source' &&
    isType(source.spec.actionTypeId, 'Source', 'CodeCommit') && source.inputs.length === 0 && source.outputs.length === 1 &&
    approval && approval.stage === 'Foundation' && isType(approval.spec.actionTypeId, 'Approval', 'Manual') &&
    approval.inputs.length === 0 && approval.outputs.length === 0 && before(source, approval) &&
    reconcile && reconcile.stage === 'Foundation' && before(approval, reconcile) &&
    (!imports || (imports.stage === 'Foundation' && before(reconcile, imports))) && build && bindings && deploy &&
    before(imports ?? reconcile, build) && before(imports ?? reconcile, bindings) && before(build, deploy) && before(bindings, deploy), 'historical-graph');

  const original = source.outputs[0];
  const sourceConfig = source.spec.configuration;
  requireEvidence(sourceConfig?.RepositoryName === 'organization' && sourceConfig.BranchName === 'main' &&
    (sourceConfig.OutputArtifactFormat === undefined || sourceConfig.OutputArtifactFormat === 'CODE_ZIP'), 'source');
  for (const action of [reconcile, ...(imports ? [imports] : []), build, bindings, deploy]) {
    requireEvidence(isType(action.spec.actionTypeId, 'Build', 'CodeBuild') && matches(action.spec.configuration?.ProjectName, projectName) &&
      (action.spec.configuration?.BatchEnabled === undefined || action.spec.configuration.BatchEnabled === 'false') &&
      (action === deploy || (exactLabels(action.inputs, [original]) &&
        (action.spec.configuration?.PrimarySource === undefined || action.spec.configuration.PrimarySource === original))), 'historical-graph');
  }
  requireEvidence(build.outputs.length === 1 && bindings.outputs.length === 1 && deploy.outputs.length === 0 &&
    exactLabels(deploy.inputs, [original, build.outputs[0], bindings.outputs[0]]) && deploy.spec.configuration?.PrimarySource === original &&
    new Set([build, bindings, deploy].map(({ spec }) => spec.configuration?.ProjectName)).size === 3, 'historical-graph');
  for (const action of actions.values()) {
    requireEvidence(action === deploy || before(action, deploy), 'historical-graph');
    for (const input of action.inputs) {
      const producer = producers.get(input);
      requireEvidence(producer && before(producer, action), 'historical-graph');
    }
  }
  return { actions, stages, source, original, reconcile, imports, build, bindings, deploy, bucket };
}

function artifactLocations(rows: ArtifactDetail[] | undefined, names: string[], bucket: string): Map<string, Location> {
  const list = rows === undefined ? [] : rows;
  requireEvidence(Array.isArray(list) && list.length === names.length, 'artifact-routing');
  const locations = new Map<string, Location>();
  for (const row of list) {
    const name = row?.name;
    const location = row?.s3location;
    requireEvidence(typeof name === 'string' && names.includes(name) && !locations.has(name) && location?.bucket === bucket &&
      typeof location.key === 'string' && location.key.length > 0 && Buffer.byteLength(location.key) <= 1024 &&
      !/[\x00-\x1f\x7f]/.test(location.key), 'artifact-routing');
    locations.set(name, { bucket, key: location.key });
  }
  return locations;
}

type JoinedBuild = Readonly<{ row: ActionExecutionDetail; build: Build }>;
type ProducerDigests = { releaseSha256: string; bindingsSha256: string };
type EvidenceRequest = { phase: 'deploy'; pin: PortalPipelineProvenancePin; requireProducerContent?: boolean } |
  { phase: 'bindings'; pin: PortalBindingsPipelineProvenancePin };
type Evidence = { phase: 'deploy'; routing: PortalPipelineProvenance; digests: ProducerDigests | undefined } |
  { phase: 'bindings'; routing: PortalBindingsPipelineProvenance };

async function readPortalPipelineEvidence(request: EvidenceRequest, clients: PortalPipelineProvenanceClients): Promise<Evidence> {
  try {
    const checked = request.phase === 'bindings' ? bindingsPinSchema.safeParse(request.pin) : deployPinSchema.safeParse(request.pin);
    requireEvidence(checked.success, 'scope');
    const pin = checked.data;
    const currentBuildArn = 'currentBindingsBuildArn' in pin ? pin.currentBindingsBuildArn : pin.currentDeployBuildArn;
    const currentDenial = request.phase === 'bindings' ? 'current-bindings' : 'current-deploy';
    const buildArnPrefix = `arn:aws:codebuild:${pin.homeRegion}:${pin.orgInfraAccountId}:build/`;
    requireEvidence(pin.pipelineArn === `arn:aws:codepipeline:${pin.homeRegion}:${pin.orgInfraAccountId}:${PIPELINE}` &&
      currentBuildArn.startsWith(buildArnPrefix), 'scope');
    const executionRequest = { pipelineName: PIPELINE, pipelineExecutionId: pin.pipelineExecutionId };
    async function readRunningExecution() {
      const executionReply = await clients.pipeline.send(new GetPipelineExecutionCommand(executionRequest));
      const execution = executionReply?.pipelineExecution;
      requireEvidence(ok(executionReply) && execution?.pipelineName === PIPELINE && execution.pipelineExecutionId === pin.pipelineExecutionId &&
        execution.pipelineVersion === pin.pipelineVersion && execution.executionType === 'STANDARD' && execution.executionMode === 'QUEUED' &&
        execution.rollbackMetadata === undefined && execution.status === 'InProgress', 'execution');
      return execution;
    }
    function checkRevision(execution: Awaited<ReturnType<typeof readRunningExecution>>, original: string) {
      requireEvidence(Array.isArray(execution.artifactRevisions) && execution.artifactRevisions.length === 1 &&
        execution.artifactRevisions[0]?.name === original && execution.artifactRevisions[0].revisionId === pin.approvedRevision, 'source');
    }
    const execution = await readRunningExecution();

    const graphReply = await clients.pipeline.send(new GetPipelineCommand({ name: PIPELINE, version: pin.pipelineVersion }));
    const graph = graphReply?.pipeline;
    requireEvidence(ok(graphReply) && graphReply.metadata?.pipelineArn === pin.pipelineArn && graph &&
      createHash('sha256').update(canonicalJson(graph), 'utf8').digest('hex') === pin.approvedGraphSha256, 'historical-graph');
    const { actions, stages: graphStages, source, original, reconcile, imports, build, bindings, deploy, bucket } = inspectGraph(graph, pin);
    checkRevision(execution, original);
    const activeAction = request.phase === 'bindings' ? bindings : deploy;
    // Deploy's existing graph policy allows both producers to precede it in parallel. This new
    // checkpoint requires Build to have completed *before* Bindings can start in the approved graph.
    requireEvidence(request.phase === 'deploy' || (before(build, bindings) && [...actions.values()].every((action) =>
      action === bindings || before(action, bindings) || before(bindings, action))), 'historical-graph');
    const expected = new Set([...actions.values()].filter((action) => action === activeAction || before(action, activeAction)));

    const page = await clients.pipeline.send(new ListActionExecutionsCommand({ pipelineName: PIPELINE,
      filter: { pipelineExecutionId: pin.pipelineExecutionId }, maxResults: MAX_ACTIONS }));
    requireEvidence(ok(page) && page.nextToken === undefined && Array.isArray(page.actionExecutionDetails) &&
      page.actionExecutionDetails.length === expected.size, 'action-history');
    const history = new Map<Action, ActionExecutionDetail & { actionExecutionId: string }>();
    const actionsByExecutionId = new Map<string, Action>();
    const outputs = new Map<string, Route>();
    const keys = new Set<string>();
    for (const row of page.actionExecutionDetails) {
      const action = typeof row?.actionName === 'string' && actions.get(row.actionName);
      requireEvidence(action && expected.has(action) && !history.has(action) && row.stageName === action.stage && row.pipelineVersion === pin.pipelineVersion &&
        row.pipelineExecutionId === pin.pipelineExecutionId && matches(row.actionExecutionId, uuid) && !actionsByExecutionId.has(row.actionExecutionId) &&
        row.status === (action === activeAction ? 'InProgress' : 'Succeeded'), 'action-history');
      const input = row.input;
      requireEvidence(input?.actionTypeId && canonicalJson(input.actionTypeId) === canonicalJson(action.spec.actionTypeId) &&
        canonicalJson(input.configuration ?? {}) === canonicalJson(action.spec.configuration ?? {}) && input.namespace === action.spec.namespace &&
        (input.region === undefined || input.region === pin.homeRegion) &&
        (input.roleArn === (action.spec.roleArn ?? graph.roleArn) || (input.roleArn === undefined && action.spec.roleArn === undefined)) &&
        row.output?.executionResult?.errorDetails === undefined, 'action-history');
      history.set(action, { ...row, actionExecutionId: row.actionExecutionId });
      actionsByExecutionId.set(row.actionExecutionId, action);
      const reported = row.output?.outputArtifacts;
      // In-progress Bindings has a declared output but need not have an S3 locator yet. If a
      // locator is reported, validate it like any other route; never return it as producer evidence.
      if (action === activeAction && action === bindings && emptyList(reported)) continue;
      for (const [artifactName, location] of artifactLocations(reported, action.outputs, bucket)) {
        requireEvidence(!keys.has(location.key), 'artifact-routing');
        keys.add(location.key);
        outputs.set(artifactName, { artifactName, ...location, actionExecutionId: row.actionExecutionId });
      }
    }
    for (const [action, row] of history) {
      for (const [name, location] of artifactLocations(row.input?.inputArtifacts, action.inputs, bucket)) {
        const produced = outputs.get(name);
        requireEvidence(produced?.key === location.key, 'artifact-routing');
      }
    }
    const sourceRow = history.get(source)!;
    const resolvedSource = sourceRow.input?.resolvedConfiguration;
    requireEvidence(resolvedSource?.BranchName === 'main' && resolvedSource.RepositoryName === 'organization' &&
      resolvedSource.OutputArtifactFormat === source.spec.configuration?.OutputArtifactFormat &&
      sourceRow.output?.outputVariables?.CommitId === pin.approvedRevision &&
      sourceRow.output.outputVariables.BranchName === 'main' && sourceRow.output.outputVariables.RepositoryName === 'organization', 'source');
    const sourceRoute = outputs.get(original)!;
    const sourceZipArn = `arn:aws:s3:::${sourceRoute.bucket}/${sourceRoute.key}`;

    function resolvedProject(action: Action) {
      const config = action.spec.configuration!;
      const resolved = history.get(action)?.input?.resolvedConfiguration;
      requireEvidence(resolved?.ProjectName === config.ProjectName && resolved.PrimarySource === config.PrimarySource &&
        resolved.BatchEnabled === config.BatchEnabled, 'action-history');
      return config.ProjectName;
    }
    resolvedProject(reconcile);
    if (imports) resolvedProject(imports);
    function buildTarget(action: Action) {
      const row = history.get(action)!;
      const project = resolvedProject(action);
      const id = normalizeBuildId(row.output?.executionResult?.externalExecutionId, buildArnPrefix, project);
      requireEvidence(id, 'build-readback');
      return { action, row, id, arn: `${buildArnPrefix}${id}`, project };
    }
    const upstreamBuild = buildTarget(build);
    const bindingsTarget = buildTarget(bindings);
    const deployTarget = request.phase === 'deploy' ? buildTarget(deploy) : undefined;
    const buildTargets = deployTarget ? [upstreamBuild, bindingsTarget, deployTarget] : [upstreamBuild, bindingsTarget];
    const activeTarget = deployTarget ?? bindingsTarget;
    requireEvidence(activeTarget.arn === currentBuildArn, currentDenial);
    const buildsReply = await clients.build.send(new BatchGetBuildsCommand({ ids: buildTargets.map(({ id }) => id) }));
    requireEvidence(ok(buildsReply) && emptyList(buildsReply.buildsNotFound) && Array.isArray(buildsReply.builds) &&
      buildsReply.builds.length === buildTargets.length, 'build-readback');
    const buildsById = new Map(buildsReply.builds.map((candidate) => [candidate?.id, candidate]));
    function joinBuild({ action, row, id, arn, project }: (typeof buildTargets)[number]) {
      const candidate = buildsById.get(id);
      const active = action === activeAction;
      requireEvidence(candidate?.arn === arn && candidate.projectName === project && candidate.initiator === `codepipeline/${PIPELINE}` &&
        candidate.source?.type === 'CODEPIPELINE' && candidate.resolvedSourceVersion === pin.approvedRevision &&
        candidate.buildBatchArn === undefined && candidate.buildStatus === (active ? 'IN_PROGRESS' : 'SUCCEEDED') &&
        candidate.buildComplete === !active && (!active || candidate.endTime === undefined), 'build-readback');
      const retry = candidate.autoRetryConfig;
      // autoRetryLimit is configuration, not a retry. The links may be null for builds without a neighbor.
      requireEvidence(retry === undefined || (retry && noAttempt(retry.autoRetryNumber) &&
        retry.previousAutoRetry == null && retry.nextAutoRetry == null), 'build-readback');
      // The optional primary ZIP ARN corroborates routing only. Never decode/normalize the S3 key or derive the revision from it.
      requireEvidence(candidate.sourceVersion === undefined || candidate.sourceVersion === candidate.resolvedSourceVersion ||
        candidate.sourceVersion === sourceZipArn, 'artifact-routing');
      return { row, build: candidate };
    }
    const buildProducer = joinBuild(upstreamBuild);
    const bindingsAttempt = joinBuild(bindingsTarget);
    const actualInputRevision = (deployTarget ? joinBuild(deployTarget) : bindingsAttempt).build.resolvedSourceVersion;
    const digests = request.phase === 'deploy' && request.requireProducerContent ? {
      releaseSha256: corroborateProducerDigest(buildProducer, RELEASE_EXPORT),
      bindingsSha256: corroborateProducerDigest(bindingsAttempt, BINDINGS_EXPORT),
    } : undefined;

    // Independent latest-stage observation, not a lookup of the already pinned historical execution alone.
    checkRevision(await readRunningExecution(), original);
    const state = await clients.pipeline.send(new GetPipelineStateCommand({ name: PIPELINE }));
    requireEvidence(ok(state) && state.pipelineName === PIPELINE && state.pipelineVersion === pin.pipelineVersion &&
      Array.isArray(state.stageStates), currentDenial);
    for (const row of state.stageStates) {
      const stageIndex = row?.stageName ? graphStages.get(row.stageName) : undefined;
      if (stageIndex === undefined) continue;
      const latestId = row.latestExecution?.pipelineExecutionId;
      // Only latestExecution says the stage ran. An inbound execution can still be waiting.
      if (latestId === pin.pipelineExecutionId && stageIndex !== activeAction.stageIndex) {
        requireEvidence(stageIndex < activeAction.stageIndex && row.latestExecution?.status === 'Succeeded', currentDenial);
      }
      // Stage retry metadata has no execution ID of its own. Do not apply it to this execution when the
      // latest stage execution is known to be another one; absent/ambiguous attribution cannot clear a signal.
      if (!matches(latestId, uuid) || latestId === pin.pipelineExecutionId) {
        const retry = row.retryStageMetadata;
        requireEvidence(retry === undefined || (retry && noAttempt(retry.autoStageRetryAttempt) &&
          noAttempt(retry.manualStageRetryAttempt) && retry.latestRetryTrigger === undefined), currentDenial);
      }
      // Latest actions have no pipeline execution ID. Attribute them by the exact history attempt,
      // not by the surrounding stage's latest execution, which can describe a different run.
      if (!Array.isArray(row.actionStates)) continue;
      for (const actionState of row.actionStates) {
        const latest = actionState?.latestExecution;
        if (typeof latest?.actionExecutionId !== 'string') continue;
        const prerequisite = actionsByExecutionId.get(latest.actionExecutionId);
        if (!prerequisite || prerequisite === activeAction) continue;
        requireEvidence(prerequisite.stageIndex === stageIndex && prerequisite.name === actionState.actionName &&
          latest.status === 'Succeeded' && latest.errorDetails === undefined, currentDenial);
      }
    }
    const stages = state.stageStates.filter((stage) => stage?.stageName === activeAction.stage);
    const stage = stages[0];
    requireEvidence(stages.length === 1 && stage.latestExecution?.pipelineExecutionId === pin.pipelineExecutionId &&
      stage.latestExecution.status === 'InProgress' && stage.latestExecution.type === 'STANDARD' && Array.isArray(stage.actionStates), currentDenial);
    const attempts = stage.actionStates.filter((action) => action?.actionName === activeAction.name);
    const active = attempts[0]?.latestExecution;
    requireEvidence(attempts.length === 1 && active?.actionExecutionId === activeTarget.row.actionExecutionId && active.status === 'InProgress' &&
      active.errorDetails === undefined &&
      normalizeBuildId(active.externalExecutionId, buildArnPrefix, activeTarget.project) === activeTarget.id && actualInputRevision, currentDenial);

    const routing = { installationId: pin.installationId, orgInfraAccountId: pin.orgInfraAccountId,
      homeRegion: pin.homeRegion, pipelineArn: pin.pipelineArn, pipelineVersion: pin.pipelineVersion,
      pipelineExecutionId: pin.pipelineExecutionId, approvedRevision: pin.approvedRevision, actualInputRevision,
      source: Object.freeze(sourceRoute),
      build: Object.freeze({ ...outputs.get(build.outputs[0])!, producerBuildArn: upstreamBuild.arn }),
    };
    const attempt = Object.freeze({ actionExecutionId: activeTarget.row.actionExecutionId, buildArn: activeTarget.arn });
    if (!deployTarget) return { phase: 'bindings', routing: Object.freeze({ ...routing, kind: 'bindings-routing-only', bindings: attempt }) };

    return { phase: 'deploy', digests, routing: Object.freeze({
      ...routing, kind: 'pipeline-routing-only', deploy: attempt,
      bindings: Object.freeze({ ...outputs.get(bindings.outputs[0])!, producerBuildArn: bindingsTarget.arn }),
    }) };
  } catch (error) {
    if (error instanceof EvidenceDenied) throw error;
    throw new EvidenceDenied('native-read');
  }
}

/** Verify native control-plane routing, not S3 object versions or the bytes unpacked into any build. No deployment authority. */
export async function readPortalPipelineProvenance(
  trustedPin: PortalPipelineProvenancePin,
  clients: PortalPipelineProvenanceClients,
): Promise<PortalPipelineProvenance> {
  const evidence = await readPortalPipelineEvidence({ phase: 'deploy', pin: trustedPin }, clients);
  requireEvidence(evidence.phase === 'deploy', 'current-deploy');
  return evidence.routing;
}

/** Corroborate the active Bindings attempt and its input route, not the config bytes or a completed output. */
export async function readPortalBindingsPipelineProvenance(
  trustedPin: PortalBindingsPipelineProvenancePin, clients: PortalPipelineProvenanceClients,
): Promise<PortalBindingsPipelineProvenance> {
  const evidence = await readPortalPipelineEvidence({ phase: 'bindings', pin: trustedPin }, clients);
  requireEvidence(evidence.phase === 'bindings', 'current-bindings');
  return evidence.routing;
}

const RELEASE_EXPORT = 'ORG_FORGE_PORTAL_RELEASE_SHA256';
const BINDINGS_EXPORT = 'ORG_FORGE_PORTAL_BINDINGS_SHA256';

function corroborateProducerDigest({ row, build }: JoinedBuild, name: typeof RELEASE_EXPORT | typeof BINDINGS_EXPORT): string {
  const variables = row.output?.outputVariables;
  requireEvidence(variables && typeof variables === 'object' && !Array.isArray(variables) && Object.hasOwn(variables, name), 'producer-content');
  const digest = variables[name];
  requireEvidence(matches(digest, /^[a-f0-9]{64}$/) && digest.length === 64, 'producer-content');
  const exports = build.exportedEnvironmentVariables;
  requireEvidence(Array.isArray(exports), 'producer-content');
  const named = exports.filter((entry) => entry?.name === name);
  requireEvidence(named.length === 1 && named[0].value === digest, 'producer-content');
  return digest;
}

function bindEnvelope(reader: PortalDeployArtifactReader, envelope: 'release.json' | 'bindings.json', digest: string): PortalDeployArtifactReader {
  return {
    metadata: reader.metadata,
    async readFile(path, maxBytes) {
      const bytes = await reader.readFile(path, maxBytes);
      if (path !== envelope) return bytes;
      if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxBytes) {
        throw new Error('invalid portal envelope read');
      }
      // Seal the bytes before hashing; only this checked copy can reach T6d1, never the reader's view.
      const snapshot = new Uint8Array(bytes);
      assertPortalArtifactDigest(envelope, digest, snapshot);
      return snapshot;
    },
  };
}

export type PortalPipelineDeployInputPin = PortalPipelineProvenancePin & Readonly<{
  customTemplates: boolean;
  buildArtifactId: string;
  bindingsArtifactId: string;
}>;

export type VerifiedPortalPipelineDeployInput = Readonly<{
  kind: 'pipeline-content-bound';
  routing: PortalPipelineProvenance;
  input: VerifiedPortalDeployInput;
}>;

/**
 * Bind exact payload content to the approved producer attempts. The caller must independently authenticate
 * this invocation, approve the actual projects and buildspecs, and scope the bounded readers to their pinned
 * inputs. This is neither an outer ZIP S3 version receipt nor authorization to publish or deploy.
 */
export async function verifyPortalPipelineDeployInput(
  trustedPin: PortalPipelineDeployInputPin,
  clients: PortalPipelineProvenanceClients,
  build: PortalDeployArtifactReader,
  bindings: PortalDeployArtifactReader,
): Promise<VerifiedPortalPipelineDeployInput> {
  const { customTemplates, buildArtifactId, bindingsArtifactId, ...pipelinePin } = trustedPin;
  const evidence = await readPortalPipelineEvidence({ phase: 'deploy', pin: pipelinePin, requireProducerContent: true }, clients);
  requireEvidence(evidence.phase === 'deploy', 'current-deploy');
  const { routing, digests } = evidence;
  requireEvidence(digests, 'producer-content');
  const input = await verifyPortalDeployInput({
    installationId: routing.installationId, orgInfraAccountId: routing.orgInfraAccountId, homeRegion: routing.homeRegion,
    approvedRevision: routing.approvedRevision, actualInputRevision: routing.actualInputRevision,
    customTemplates, buildArtifactId, bindingsArtifactId,
  }, bindEnvelope(build, 'release.json', digests.releaseSha256), bindEnvelope(bindings, 'bindings.json', digests.bindingsSha256));
  return Object.freeze({ kind: 'pipeline-content-bound', routing, input });
}
