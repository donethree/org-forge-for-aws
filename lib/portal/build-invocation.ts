import { createHash } from 'node:crypto';
import {
  BatchGetBuildsCommand, BatchGetProjectsCommand, type Build, type CodeBuildClient, type LogsConfig,
  type Project, type ProjectEnvironment, type ProjectSource,
} from '@aws-sdk/client-codebuild';
import { GetRoleCommand, type IAMClient } from '@aws-sdk/client-iam';
import type { PipelineDeclaration } from '@aws-sdk/client-codepipeline';
import { GetCallerIdentityCommand, type STSClient } from '@aws-sdk/client-sts';
import { isMap, parseDocument } from 'yaml';
import { z } from 'zod';
import { canonicalJson } from '../pipeline/readiness-template.js';
import type { PortalBindingsPipelineProvenance, PortalPipelineProvenance } from './pipeline-provenance.js';
import { portalReleaseCoordinatesSchema, portalReleaseRevisionSchema } from './release.js';

const PIPELINE = 'OrgForgeOrganizationPipeline';
const STAGE = 'Portal';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const projectNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{1,149}$/;
const digest = z.string().length(64).regex(/^[a-f0-9]+$/);
const arn = z.string().max(576);
const execution = portalReleaseCoordinatesSchema.extend({
  pipelineArn: arn, pipelineVersion: z.number().int().positive(), pipelineExecutionId: z.string().length(36).regex(uuid),
  approvedRevision: portalReleaseRevisionSchema, approvedGraphSha256: digest,
});
const environmentPin = z.strictObject({
  type: z.enum(['LINUX_CONTAINER', 'ARM_CONTAINER']),
  image: z.string().max(512),
  computeType: z.enum(['BUILD_GENERAL1_SMALL', 'BUILD_GENERAL1_MEDIUM', 'BUILD_GENERAL1_LARGE', 'BUILD_GENERAL1_XLARGE', 'BUILD_GENERAL1_2XLARGE']),
  imagePullCredentialsType: z.literal('SERVICE_ROLE'),
  environmentVariables: z.array(z.strictObject({
    name: z.string().regex(/^(?!(?:CODEBUILD_|AWS_))[A-Za-z_][A-Za-z0-9_]{0,127}$/),
    type: z.literal('PLAINTEXT'), value: z.string().max(4096),
  })).max(100).readonly(),
});
const projectPin = z.strictObject({
  projectArn: arn, serviceRoleArn: arn, serviceRoleId: z.string().length(21).regex(/^AROA[A-Z0-9]{17}$/),
  buildspecSha256: digest, environment: environmentPin, encryptionKeyArn: arn,
  timeoutInMinutes: z.number().int().min(5).max(2160), queuedTimeoutInMinutes: z.number().int().min(5).max(480),
  logGroupName: z.string().max(512).regex(/^[A-Za-z0-9_./#-]+$/),
});
const commonPin = {
  approvedGraph: z.custom<PipelineDeclaration>((value) => !!value && typeof value === 'object' && !Array.isArray(value)),
  project: projectPin,
};
const invocationPin = z.discriminatedUnion('action', [
  z.strictObject({ ...commonPin, action: z.literal('PortalBindings'), pipeline: execution.extend({ currentBindingsBuildArn: arn }) }),
  z.strictObject({ ...commonPin, action: z.literal('PortalDeploy'), pipeline: execution.extend({ currentDeployBuildArn: arn }) }),
]);

/** Independent protected snapshot; not a pin to construct from project, attempt, process env or checkout data. */
export type PortalBuildInvocationPin = z.input<typeof invocationPin>;
export type PortalBuildInvocationClients = Readonly<{
  build: Pick<CodeBuildClient, 'send'>;
  iam: Pick<IAMClient, 'send'>;
  /** Must sign with the actual caller's credentials, not those of the privileged lookup client or another assumed role. */
  callerSts: Pick<STSClient, 'send'>;
}>;
type Routing = PortalBindingsPipelineProvenance | PortalPipelineProvenance;
type ProjectPin = z.output<typeof projectPin>;
type Denial = 'scope' | 'handoff' | 'graph' | 'project' | 'attempt' | 'role' | 'caller' | 'native-read';

class EvidenceDenied extends Error {
  constructor(reason: Denial) { super(`portal build invocation: ${reason}`); }
}
function requireEvidence(value: unknown, reason: Denial): asserts value {
  if (!value) throw new EvidenceDenied(reason);
}
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
const ok = (response: { $metadata?: { httpStatusCode?: number } } | undefined) => response?.$metadata?.httpStatusCode === 200;
const emptyList = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
const allAbsent = (...values: unknown[]) => values.every((value) => value === undefined);
const off = (value: unknown) => value === undefined || value === false;
const noText = (value: unknown) => value === undefined || value === '';
const epoch = (value: unknown) => value instanceof Date ? value.getTime() : NaN;

function checkGraph(pin: z.output<typeof invocationPin>, name: string, source: Routing['source']) {
  const { approvedGraph: graph, action, pipeline } = pin;
  requireEvidence(graph.name === PIPELINE && graph.version === pipeline.pipelineVersion && Array.isArray(graph.stages) &&
    sha256(canonicalJson(graph)) === pipeline.approvedGraphSha256 && graph.artifactStore?.type === 'S3' &&
    graph.artifactStore.location === source.bucket, 'graph');
  const actions = graph.stages.flatMap((stage) => (stage.actions ?? []).map((spec) => ({ stage: stage.name, spec })));
  const matches = actions.filter(({ spec }) => spec.name === action);
  const row = matches[0];
  const configuration = row?.spec.configuration;
  const type = row?.spec.actionTypeId;
  requireEvidence(graph.stages.filter((stage) => stage.name === STAGE).length === 1 && matches.length === 1 && row.stage === STAGE &&
    type?.category === 'Build' && type.owner === 'AWS' && type.provider === 'CodeBuild' && type.version === '1' &&
    (row.spec.region === undefined || row.spec.region === pipeline.homeRegion) && configuration?.ProjectName === name &&
    actions.filter(({ spec }) => spec.configuration?.ProjectName === name).length === 1 &&
    Object.keys(configuration).every((key) => key === 'ProjectName' || key === 'PrimarySource' || key === 'BatchEnabled') &&
    (configuration.BatchEnabled === undefined || configuration.BatchEnabled === 'false') &&
    (configuration.PrimarySource === source.artifactName || (action === 'PortalBindings' && configuration.PrimarySource === undefined)), 'graph');
}

function approvedSource(source: ProjectSource | undefined, pin: ProjectPin): boolean {
  if (source?.type !== 'CODEPIPELINE' || !noText(source.location) || !allAbsent(source.auth, source.sourceIdentifier, source.buildStatusConfig) ||
    !off(source.insecureSsl) || !off(source.reportBuildStatus) ||
    (source.gitCloneDepth !== undefined && source.gitCloneDepth !== 0 && source.gitCloneDepth !== 1) ||
    (source.gitSubmodulesConfig !== undefined && source.gitSubmodulesConfig?.fetchSubmodules !== false)) return false;
  const buildspec = source.buildspec;
  if (typeof buildspec !== 'string' || !buildspec.length || Buffer.byteLength(buildspec) > 65536 || sha256(buildspec) !== pin.buildspecSha256) return false;
  // Distinguish an inline buildspec from a path/ARN; the independent digest approves the exact bytes, not parsed YAML.
  const doc = parseDocument(buildspec);
  return !doc.errors.length && !doc.warnings.length && isMap(doc.contents) && doc.get('version') === 0.2 && isMap(doc.get('phases', true));
}

function approvedEnvironment(actual: ProjectEnvironment | undefined, pin: ProjectPin['environment']): boolean {
  if (actual?.type !== pin.type || actual.image !== pin.image || actual.computeType !== pin.computeType ||
    actual.imagePullCredentialsType !== pin.imagePullCredentialsType || actual.privilegedMode !== false ||
    !allAbsent(actual.certificate, actual.computeConfiguration, actual.fleet, actual.registryCredential, actual.dockerServer, actual.hostKernel) ||
    !Array.isArray(actual.environmentVariables) || actual.environmentVariables.length !== pin.environmentVariables.length) return false;
  return pin.environmentVariables.every(({ name, type, value }) => {
    const matches = actual.environmentVariables!.filter((variable) => variable?.name === name);
    return matches.length === 1 && matches[0].type === type && matches[0].value === value;
  });
}

function commonConfiguration(value: Project | Build, pin: ProjectPin): boolean {
  const cache = value.cache;
  return value.serviceRole === pin.serviceRoleArn && approvedSource(value.source, pin) && approvedEnvironment(value.environment, pin.environment) &&
    value.timeoutInMinutes === pin.timeoutInMinutes && value.queuedTimeoutInMinutes === pin.queuedTimeoutInMinutes &&
    value.encryptionKey === pin.encryptionKeyArn && cache?.type === 'NO_CACHE' && noText(cache.location) && noText(cache.cacheNamespace) &&
    emptyList(cache.modes) && emptyList(value.secondarySources) && emptyList(value.secondarySourceVersions) &&
    emptyList(value.secondaryArtifacts) && emptyList(value.fileSystemLocations) && value.vpcConfig === undefined;
}

function approvedLogs(config: LogsConfig | undefined, group: string, allowOmittedGroup: boolean): boolean {
  const cw = config?.cloudWatchLogs;
  const s3 = config?.s3Logs;
  return cw?.status === 'ENABLED' && (cw.groupName === group || (allowOmittedGroup && cw.groupName === undefined)) &&
    noText(cw.streamName) && s3?.status === 'DISABLED' && noText(s3.location) && off(s3.encryptionDisabled) &&
    (s3.bucketOwnerAccess === undefined || s3.bucketOwnerAccess === 'NONE');
}

function checkProject(project: Project, pin: ProjectPin): number {
  const artifact = project.artifacts;
  const created = epoch(project.created);
  const modified = epoch(project.lastModified);
  requireEvidence(commonConfiguration(project, pin) && project.autoRetryLimit === 0 && project.projectVisibility === 'PRIVATE' &&
    created > 0 && modified >= created &&
    allAbsent(project.sourceVersion, project.webhook, project.buildBatchConfig, project.publicProjectAlias, project.resourceAccessRole) &&
    artifact?.type === 'CODEPIPELINE' && noText(artifact.location) && noText(artifact.path) && noText(artifact.name) &&
    noText(artifact.artifactIdentifier) && (artifact.namespaceType === undefined || artifact.namespaceType === 'NONE') &&
    (artifact.packaging === undefined || artifact.packaging === 'NONE') && off(artifact.encryptionDisabled) && off(artifact.overrideArtifactName) &&
    (artifact.bucketOwnerAccess === undefined || artifact.bucketOwnerAccess === 'NONE') && approvedLogs(project.logsConfig, pin.logGroupName, false), 'project');
  return modified;
}

function checkAttempt(build: Build, pin: ProjectPin, pipeline: z.output<typeof execution>, sourceZipArn: string, earliestStart: number) {
  const retry = build.autoRetryConfig;
  const logs = build.logs;
  const artifact = build.artifacts;
  requireEvidence(commonConfiguration(build, pin) && build.initiator === `codepipeline/${PIPELINE}` &&
    build.resolvedSourceVersion === pipeline.approvedRevision &&
    (build.sourceVersion === undefined || build.sourceVersion === pipeline.approvedRevision || build.sourceVersion === sourceZipArn) &&
    build.buildStatus === 'IN_PROGRESS' && build.buildComplete === false && epoch(build.startTime) >= earliestStart &&
    build.currentPhase !== 'COMPLETED' && (build.phases === undefined || (Array.isArray(build.phases) &&
      build.phases.every((phase) => phase && phase.phaseType !== 'COMPLETED'))) &&
    allAbsent(build.endTime, build.buildBatchArn, build.networkInterface) && retry?.autoRetryLimit === 0 && retry.autoRetryNumber === 0 &&
    retry.previousAutoRetry == null && retry.nextAutoRetry == null &&
    build.debugSession?.sessionEnabled === false && build.debugSession.sessionTarget === undefined &&
    approvedLogs(logs, pin.logGroupName, true) && logs?.groupName === pin.logGroupName &&
    typeof logs.streamName === 'string' && /^[^:\x00-\x1f\x7f]{1,512}$/.test(logs.streamName) &&
    (logs.cloudWatchLogsArn === undefined || logs.cloudWatchLogsArn ===
      `arn:aws:logs:${pipeline.homeRegion}:${pipeline.orgInfraAccountId}:log-group:${pin.logGroupName}:log-stream:${logs.streamName}`) &&
    noText(logs.s3LogsArn) && noText(logs.s3DeepLink), 'attempt');
  // BuildArtifacts is not ProjectArtifacts: there is no effective `type` or `packaging`. A reported alternate
  // output needs a separate proof; absence here is not evidence that the request omitted artifactsOverride.
  requireEvidence(artifact === undefined || (artifact && noText(artifact.location) && noText(artifact.artifactIdentifier) &&
    noText(artifact.md5sum) && noText(artifact.sha256sum) && off(artifact.encryptionDisabled) && off(artifact.overrideArtifactName) &&
    (artifact.bucketOwnerAccess === undefined || artifact.bucketOwnerAccess === 'NONE')), 'attempt');
}

const single = <T extends z.ZodType>(item: T) => z.union([item, z.tuple([item]).transform(([value]) => value)]);
const accountCondition = { 'aws:SourceAccount': single(z.string()) };
const arnCondition = { 'aws:SourceArn': single(z.string()) };
const condition = z.union([
  z.strictObject({ StringEquals: z.strictObject({ ...accountCondition, ...arnCondition }) }).transform(({ StringEquals }) => StringEquals),
  z.strictObject({ StringEquals: z.strictObject(accountCondition), ArnEquals: z.strictObject(arnCondition) })
    .transform(({ StringEquals, ArnEquals }) => ({ ...StringEquals, ...ArnEquals })),
]);
const trustPolicy = z.strictObject({
  Version: z.literal('2012-10-17'), Id: z.string().optional(),
  Statement: single(z.strictObject({
    Sid: z.string().optional(), Effect: z.literal('Allow'), Action: single(z.literal('sts:AssumeRole')),
    Principal: z.strictObject({ Service: single(z.literal('codebuild.amazonaws.com')) }), Condition: condition,
  })),
});

function approvedTrust(text: string | undefined, account: string, project: string): boolean {
  if (typeof text !== 'string' || text.length > 65536) return false;
  try {
    const json = text.trimStart().startsWith('{') ? text : decodeURIComponent(text);
    const parsed = trustPolicy.safeParse(JSON.parse(json));
    // JSON.parse alone silently accepts duplicate keys. Check uniqueness without interpreting policy expressions.
    if (!parsed.success || parseDocument(json, { uniqueKeys: true }).errors.length) return false;
    const conditions = parsed.data.Statement.Condition;
    return conditions['aws:SourceAccount'] === account && conditions['aws:SourceArn'] === project;
  } catch { return false; }
}

/**
 * A handoff for a protected host, not a gate that grants authority. Pass the actual routing result of
 * readPortalBindingsPipelineProvenance, or verifyPortalLocalPipelineDeployInput(...).routing, obtained with
 * this exact protected pipeline pin (including its graph digest), not an object supplied by the candidate.
 * This observes an active build and its effective modeled configuration, and identifies the caller's role.
 * Neither STS nor the Build record exposes the caller's IAM request-context keys codebuild:BuildArn or
 * codebuild:ProjectArn. They cannot establish that this caller session came from that particular attempt.
 */
export async function verifyPortalBuildInvocation(trustedPin: PortalBuildInvocationPin, routing: Routing, clients: PortalBuildInvocationClients) {
  try {
    const checked = invocationPin.safeParse(trustedPin);
    requireEvidence(checked.success, 'scope');
    const pin = checked.data;
    const { action, pipeline, project } = pin;
    const { orgInfraAccountId: account, homeRegion: region } = pipeline;
    const projectPrefix = `arn:aws:codebuild:${region}:${account}:project/`;
    const buildPrefix = `arn:aws:codebuild:${region}:${account}:build/`;
    const rolePrefix = `arn:aws:iam::${account}:role/`;
    const imagePrefix = `${account}.dkr.ecr.${region}.amazonaws.com/`;
    const keyPrefix = `arn:aws:kms:${region}:${account}:key/`;
    const buildArn = pin.action === 'PortalBindings' ? pin.pipeline.currentBindingsBuildArn : pin.pipeline.currentDeployBuildArn;
    const projectName = project.projectArn.slice(projectPrefix.length);
    const buildId = buildArn.slice(buildPrefix.length);
    const attemptId = buildId.slice(projectName.length + 1);
    const roleParts = /^((?:[A-Za-z0-9+=,.@_-]+\/)*)([A-Za-z0-9+=,.@_-]{1,64})$/.exec(project.serviceRoleArn.slice(rolePrefix.length));
    requireEvidence(/^(?:af|ap|ca|eu|il|me|mx|sa|us)-[a-z]+-[0-9]+$/.test(region) &&
      pipeline.pipelineArn === `arn:aws:codepipeline:${region}:${account}:${PIPELINE}` &&
      project.projectArn.startsWith(projectPrefix) && projectNamePattern.test(projectName) &&
      buildArn.startsWith(buildPrefix) && buildId.startsWith(`${projectName}:`) && attemptId.length === 36 && uuid.test(attemptId) &&
      project.serviceRoleArn.startsWith(rolePrefix) && roleParts &&
      project.environment.image.startsWith(imagePrefix) &&
      /^[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[a-f0-9]{64}$/.test(project.environment.image.slice(imagePrefix.length)) &&
      project.encryptionKeyArn.startsWith(keyPrefix) && project.encryptionKeyArn.length === keyPrefix.length + 36 &&
      uuid.test(project.encryptionKeyArn.slice(keyPrefix.length)) &&
      new Set(project.environment.environmentVariables.map(({ name }) => name)).size === project.environment.environmentVariables.length, 'scope');
    const [, rolePath, roleName] = roleParts;

    const attempt = action === 'PortalBindings' && routing?.kind === 'bindings-routing-only' ? routing.bindings :
      action === 'PortalDeploy' && routing?.kind === 'pipeline-routing-only' ? routing.deploy : undefined;
    requireEvidence(attempt?.buildArn === buildArn && typeof attempt.actionExecutionId === 'string' && attempt.actionExecutionId.length === 36 &&
      uuid.test(attempt.actionExecutionId) && routing.pipelineArn === pipeline.pipelineArn && routing.pipelineExecutionId === pipeline.pipelineExecutionId &&
      routing.pipelineVersion === pipeline.pipelineVersion && routing.installationId === pipeline.installationId &&
      routing.orgInfraAccountId === account && routing.homeRegion === region && routing.approvedRevision === pipeline.approvedRevision &&
      routing.actualInputRevision === pipeline.approvedRevision && typeof routing.source?.bucket === 'string' &&
      typeof routing.source.key === 'string' && typeof routing.source.artifactName === 'string', 'handoff');
    const actionExecutionId = attempt.actionExecutionId;
    const sourceZipArn = `arn:aws:s3:::${routing.source.bucket}/${routing.source.key}`;
    checkGraph(pin, projectName, routing.source);

    const projects = await clients.build.send(new BatchGetProjectsCommand({ names: [project.projectArn] }));
    const candidate = projects?.projects?.[0];
    requireEvidence(ok(projects) && emptyList(projects.projectsNotFound) && Array.isArray(projects.projects) && projects.projects.length === 1 &&
      candidate?.arn === project.projectArn && candidate.name === projectName, 'project');
    const modified = checkProject(candidate, project);

    const roles = await clients.iam.send(new GetRoleCommand({ RoleName: roleName }));
    const role = roles?.Role;
    const roleCreated = epoch(role?.CreateDate);
    requireEvidence(ok(roles) && role?.Arn === project.serviceRoleArn && role.RoleName === roleName && role.Path === `/${rolePath}` &&
      roleCreated > 0 && role.RoleId === project.serviceRoleId && approvedTrust(role.AssumeRolePolicyDocument, account, project.projectArn), 'role');

    const caller = await clients.callerSts.send(new GetCallerIdentityCommand({}));
    const principalPrefix = `arn:aws:sts::${account}:assumed-role/${roleName}/`;
    const session = caller?.Arn?.startsWith(principalPrefix) ? caller.Arn.slice(principalPrefix.length) : '';
    requireEvidence(ok(caller) && caller.Account === account && /^[A-Za-z0-9+=,.@_-]{2,64}$/.test(session) &&
      caller.UserId === `${project.serviceRoleId}:${session}`, 'caller');

    const builds = await clients.build.send(new BatchGetBuildsCommand({ ids: [buildId] }));
    const build = builds?.builds?.[0];
    requireEvidence(ok(builds) && emptyList(builds.buildsNotFound) && Array.isArray(builds.builds) && builds.builds.length === 1 &&
      build?.arn === buildArn && build.id === buildId && build.projectName === projectName, 'attempt');
    checkAttempt(build, project, pipeline, sourceZipArn, Math.max(modified, roleCreated));

    return Object.freeze({ kind: 'project-and-role-evidence-only' as const, stage: STAGE, action,
      pipelineArn: pipeline.pipelineArn, pipelineExecutionId: pipeline.pipelineExecutionId, pipelineVersion: pipeline.pipelineVersion,
      approvedGraphSha256: pipeline.approvedGraphSha256, approvedRevision: pipeline.approvedRevision,
      actionExecutionId, buildArn, projectArn: project.projectArn, serviceRoleArn: project.serviceRoleArn, serviceRoleId: project.serviceRoleId });
  } catch (error) {
    if (error instanceof EvidenceDenied) throw error;
    throw new EvidenceDenied('native-read');
  }
}
