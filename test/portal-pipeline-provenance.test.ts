import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { BatchGetBuildsCommand, type BatchGetBuildsCommandOutput, type Build, type CodeBuildClient } from '@aws-sdk/client-codebuild';
import { GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import {
  GetPipelineCommand, GetPipelineExecutionCommand, GetPipelineStateCommand, ListActionExecutionsCommand,
  type ActionDeclaration, type ActionExecutionDetail, type ArtifactDetail, type CodePipelineClient,
  type GetPipelineCommandOutput, type GetPipelineExecutionCommandOutput, type GetPipelineStateCommandOutput,
  type ListActionExecutionsCommandOutput,
} from '@aws-sdk/client-codepipeline';
import { describe, expect, it, vi } from 'vitest';
import { readPortalBindingsPipelineProvenance, readPortalPipelineProvenance, verifyPortalPipelineDeployInput, type PortalPipelineProvenancePin } from '../lib/portal/pipeline-provenance.js';
import type { PortalDeployArtifactReader } from '../lib/portal/deploy-input.js';
import { verifyPortalLocalPipelineDeployInput } from '../lib/portal/deploy-local.js';
import { writeApprovedClosedPortalBindings } from '../lib/portal/bindings-host.js';
import { publishPortalObject } from '../lib/portal/published-objects.js';
import { closedFoundationFixture } from './fixtures/portal-bindings-host.js';

const name = 'OrgForgeOrganizationPipeline';
const account = '111122223333';
const region = 'eu-west-1';
const bucket = 'org-forge-fixture-artifacts';
const sourceZipArn = 'arn:aws:s3:::org-forge-fixture-artifacts/execution/OrganizationSource';
const role = `arn:aws:iam::${account}:role/OrgForgePipelineRole`;
const pipelineArn = `arn:aws:codepipeline:${region}:${account}:${name}`;
const revision = '0123456789abcdef0123456789abcdef01234567';
const uuid = (n: number) => `12345678-1234-1234-1234-${String(n).padStart(12, '0')}`;
const executionId = uuid(100);
const buildId = (project: string, slot: number) => `${project}:${uuid(slot + 50)}`;
const buildArn = (id: string) => `arn:aws:codebuild:${region}:${account}:build/${id}`;
const type = (category: 'Source' | 'Approval' | 'Build', provider: string) => ({ category, provider, owner: 'AWS' as const, version: '1' });
const codebuild = type('Build', 'CodeBuild');
const artifact = (label: string): ArtifactDetail => ({ name: label, s3location: { bucket, key: `execution/${label}` } });
const metadata = { httpStatusCode: 200 };

function graphDigest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, node) => node !== null && typeof node === 'object' && !Array.isArray(node)
    ? Object.fromEntries(Object.entries(node).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : node);
  return createHash('sha256').update(canonical).digest('hex');
}

function fixture(withImports = false, phase: 'deploy' | 'bindings' = 'deploy', scope = {
  account, region, installationId: 'org-forge:123456789012:o-fixture',
}) {
  const { account, region, installationId } = scope;
  const role = `arn:aws:iam::${account}:role/OrgForgePipelineRole`;
  const pipelineArn = `arn:aws:codepipeline:${region}:${account}:${name}`;
  const scopedBuildArn = (id: string) => `arn:aws:codebuild:${region}:${account}:build/${id}`;
  const action = (actionName: string, order: number, inputs: string[], outputs: string[], configuration: Record<string, string> = { ProjectName: `${actionName}Project` }): ActionDeclaration => ({
    name: actionName, actionTypeId: codebuild, runOrder: order, configuration,
    inputArtifacts: inputs.map((label) => ({ name: label })), outputArtifacts: outputs.map((label) => ({ name: label })),
  });
  const source: ActionDeclaration = {
    ...action('organization_main', 1, [], ['OrganizationSource']), actionTypeId: type('Source', 'CodeCommit'), namespace: 'OrgSource',
    configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: 'false' },
  };
  const approval: ActionDeclaration = { name: 'ApproveFoundation', actionTypeId: type('Approval', 'Manual') };
  const build = action('PortalBuild', 1, ['OrganizationSource'], ['PortalRelease']);
  const bindings = action('PortalBindings', phase === 'bindings' ? 2 : 1, ['OrganizationSource'], ['PortalProjection']);
  const deploy = action('PortalDeploy', phase === 'bindings' ? 3 : 2, ['PortalRelease', 'OrganizationSource', 'PortalProjection'], [], {
    ProjectName: 'PortalDeployProject', PrimarySource: 'OrganizationSource',
  });
  const graph: GetPipelineCommandOutput = { $metadata: metadata, metadata: { pipelineArn }, pipeline: {
    name, version: 7, roleArn: role, pipelineType: 'V2', executionMode: 'QUEUED', artifactStore: { type: 'S3', location: bucket }, stages: [
      { name: 'Source', actions: [source] },
      { name: 'Build', actions: [action('Synth', 1, ['OrganizationSource'], ['Assembly'])] },
      { name: 'UpdatePipeline', actions: [action('SelfMutate', 1, ['Assembly'], [])] },
      { name: 'Foundation', actions: [approval, action('Reconcile', 2, ['OrganizationSource'], []),
        ...(withImports ? [action('ImportAccounts', 3, ['OrganizationSource'], [])] : [])] },
      { name: 'Portal', actions: [build, bindings, deploy] },
    ],
  } };
  const execution: GetPipelineExecutionCommandOutput = { $metadata: metadata, pipelineExecution: {
    pipelineName: name, pipelineVersion: 7, pipelineExecutionId: executionId, status: 'InProgress', executionType: 'STANDARD', executionMode: 'QUEUED',
    artifactRevisions: [{ name: 'OrganizationSource', revisionId: revision }],
  } };
  const builds: NonNullable<BatchGetBuildsCommandOutput['builds']> = [];
  const actions: ListActionExecutionsCommandOutput = { $metadata: metadata, actionExecutionDetails: [] };
  let slot = 0;
  const activeSpec = phase === 'bindings' ? bindings : deploy;
  for (const stage of graph.pipeline!.stages!) for (const spec of stage.actions!) {
    const slotId = ++slot;
    if (phase === 'bindings' && spec === deploy) continue;
    const project = spec.configuration?.ProjectName;
    const active = spec === activeSpec;
    const id = project ? buildId(project, slotId) : undefined;
    if (id && (spec === build || spec === bindings || spec === deploy)) builds.push({
      id, arn: scopedBuildArn(id), projectName: project, source: { type: 'CODEPIPELINE' }, resolvedSourceVersion: revision,
      buildStatus: active ? 'IN_PROGRESS' : 'SUCCEEDED', buildComplete: !active, initiator: `codepipeline/${name}`,
      // The SDK does not make a CodePipeline ZIP version/receipt available here.
    });
    actions.actionExecutionDetails!.unshift({ stageName: stage.name, actionName: spec.name, pipelineVersion: 7, pipelineExecutionId: executionId,
      actionExecutionId: uuid(slotId), status: active ? 'InProgress' : 'Succeeded', input: {
        actionTypeId: spec.actionTypeId, configuration: spec.configuration && { ...spec.configuration },
        resolvedConfiguration: spec.configuration && { ...spec.configuration }, region, roleArn: role, namespace: spec.namespace,
        inputArtifacts: [...(spec.inputArtifacts ?? [])].reverse().map((a) => artifact(a.name!)),
      }, output: {
        outputArtifacts: active && phase === 'bindings' ? undefined : spec.outputArtifacts?.map((a) => artifact(a.name!)),
        executionResult: id ? { externalExecutionId: id } : undefined,
        outputVariables: spec === source ? { CommitId: revision, BranchName: 'main', RepositoryName: 'organization' } : undefined,
      },
    });
  }
  // Native state is independent of the exact-execution history query.
  const activeSlot = phase === 'bindings' ? slot - 1 : slot;
  const current: GetPipelineStateCommandOutput = { $metadata: metadata, pipelineName: name, pipelineVersion: 7, stageStates: [{ stageName: 'Portal',
    latestExecution: { pipelineExecutionId: executionId, status: 'InProgress', type: 'STANDARD' }, actionStates: [{ actionName: activeSpec.name,
      latestExecution: { actionExecutionId: uuid(activeSlot), externalExecutionId: buildId(activeSpec.configuration!.ProjectName, activeSlot), status: 'InProgress' },
    }],
  }] };
  const buildReply: BatchGetBuildsCommandOutput = { $metadata: metadata, builds: [...builds].reverse(), buildsNotFound: [] };
  const pin: PortalPipelineProvenancePin = { installationId, orgInfraAccountId: account, homeRegion: region,
    pipelineArn, pipelineVersion: 7, pipelineExecutionId: executionId, approvedGraphSha256: graphDigest(graph.pipeline), approvedRevision: revision,
    currentDeployBuildArn: scopedBuildArn(buildId('PortalDeployProject', slot)),
  };
  const row = (label: string): ActionExecutionDetail => actions.actionExecutionDetails!.find((entry) => entry.actionName === label)!;
  const findBuild = (label: string): Build => builds.find((entry) => entry.projectName === `${label}Project`)!;
  const requests: object[] = [];
  let finalExecution: GetPipelineExecutionCommandOutput | undefined;
  const clients = {
    pipeline: { send: async (command: unknown) => {
      requests.push(command as object);
      if (command instanceof GetPipelineCommand) return graph;
      if (command instanceof GetPipelineExecutionCommand) return requests.length === 1 ? execution : (finalExecution ?? execution);
      if (command instanceof ListActionExecutionsCommand) return actions;
      if (command instanceof GetPipelineStateCommand) return current;
      throw new Error('unexpected pipeline command');
    } } as Pick<CodePipelineClient, 'send'>,
    build: { send: async (command: unknown) => {
      requests.push(command as object);
      if (!(command instanceof BatchGetBuildsCommand)) throw new Error('unexpected build command');
      return buildReply;
    } } as Pick<CodeBuildClient, 'send'>,
  };
  return { graph, execution, actions, buildReply, current, pin, clients, requests, row, findBuild,
    stopAfterFirstRead: () => { finalExecution = structuredClone(execution); finalExecution.pipelineExecution!.status = 'Stopping'; },
    repinGraph: () => { pin.approvedGraphSha256 = graphDigest(graph.pipeline); } };
}

describe('portal pipeline provenance (AWS SDK senders faked)', () => {
  it.each([false, true])('binds approved execution, upstream outputs and current Deploy (Imports %s)', async (imports) => {
    const f = fixture(imports);
    const result = await readPortalPipelineProvenance(f.pin, f.clients);
    const firstPortalSlot = imports ? 7 : 6;
    expect(result).toEqual({
      kind: 'pipeline-routing-only', installationId: 'org-forge:123456789012:o-fixture', orgInfraAccountId: account, homeRegion: region,
      pipelineArn, pipelineVersion: 7, pipelineExecutionId: executionId, approvedRevision: revision, actualInputRevision: revision,
      source: { artifactName: 'OrganizationSource', bucket, key: 'execution/OrganizationSource', actionExecutionId: uuid(1) },
      build: { artifactName: 'PortalRelease', bucket, key: 'execution/PortalRelease', actionExecutionId: uuid(firstPortalSlot),
        producerBuildArn: buildArn(buildId('PortalBuildProject', firstPortalSlot)) },
      bindings: { artifactName: 'PortalProjection', bucket, key: 'execution/PortalProjection', actionExecutionId: uuid(firstPortalSlot + 1),
        producerBuildArn: buildArn(buildId('PortalBindingsProject', firstPortalSlot + 1)) },
      deploy: { actionExecutionId: uuid(firstPortalSlot + 2), buildArn: buildArn(buildId('PortalDeployProject', firstPortalSlot + 2)) },
    });
    expect(f.requests.filter((c) => c instanceof GetPipelineCommand).map((c) => c.input)).toEqual([{ name, version: 7 }]);
    expect(f.requests.filter((c) => c instanceof GetPipelineExecutionCommand).map((c) => c.input)).toEqual([
      { pipelineName: name, pipelineExecutionId: executionId },
      { pipelineName: name, pipelineExecutionId: executionId },
    ]);
    expect(f.requests.filter((c) => c instanceof ListActionExecutionsCommand).map((c) => c.input)).toEqual([
      { pipelineName: name, filter: { pipelineExecutionId: executionId }, maxResults: 100 },
    ]);
    expect(f.requests.filter((c) => c instanceof BatchGetBuildsCommand).map((c) => c.input)).toEqual([{ ids: [
      buildId('PortalBuildProject', firstPortalSlot), buildId('PortalBindingsProject', firstPortalSlot + 1), buildId('PortalDeployProject', firstPortalSlot + 2),
    ] }]);
    expect(f.requests.at(-1)).toBeInstanceOf(GetPipelineStateCommand);
  });

  it('admits Deploy with completed prerequisites and an unrelated latest action in the same stage', async () => {
    const f = fixture();
    f.current.stageStates!.push({ stageName: 'Foundation', latestExecution: { pipelineExecutionId: executionId, status: 'Succeeded' } });
    f.current.stageStates![0].actionStates!.push(
      { actionName: 'PortalBuild', latestExecution: { actionExecutionId: f.row('PortalBuild').actionExecutionId, status: 'Succeeded' } },
      { actionName: 'PortalBindings', latestExecution: { actionExecutionId: uuid(402), status: 'Failed', errorDetails: { code: 'OtherAttempt' } } },
    );
    f.findBuild('PortalDeploy').startTime = new Date(2);
    f.findBuild('PortalBuild').endTime = new Date(1);
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({ kind: 'pipeline-routing-only' });
  });

  it('denies a reported endTime for the active Deploy build', async () => {
    const f = fixture();
    f.findBuild('PortalDeploy').endTime = new Date(1);
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: build-readback$/);
  });

  type Fixture = ReturnType<typeof fixture>;
  const portalActions = ['PortalBuild', 'PortalBindings', 'PortalDeploy'];
  it('corroborates the exact original-source ZIP reported by each CodeBuild action as routing only', async () => {
    const f = fixture();
    for (const action of portalActions) f.findBuild(action).sourceVersion = sourceZipArn;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({
      kind: 'pipeline-routing-only', actualInputRevision: revision, source: { bucket, key: 'execution/OrganizationSource' },
    });
  });

  it.each(portalActions)('denies a different primary ZIP reported by %s', async (action) => {
    const f = fixture();
    f.findBuild(action).sourceVersion = `arn:aws:s3:::${bucket}/execution/PortalRelease`;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: artifact-routing$/);
  });

  it.each([
    'arn:aws:s3:::foreign/execution/OrganizationSource', `${sourceZipArn}?versionId=123`,
    `arn:aws-us-gov:s3:::${bucket}/execution/OrganizationSource`, `arn:aws:s3:::${bucket}`,
    `s3://${bucket}/execution/OrganizationSource`, `${bucket}/execution/OrganizationSource`,
    `${sourceZipArn}\n`, '',
  ])('denies an unsupported or mismatched primary ZIP location (%j)', async (sourceVersion) => {
    const f = fixture();
    f.findBuild('PortalDeploy').sourceVersion = sourceVersion;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: artifact-routing$/);
  });

  it('does not need a primary ZIP ARN if sourceVersion merely echoes the corroborated revision', async () => {
    const f = fixture();
    f.findBuild('PortalDeploy').sourceVersion = revision;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({ actualInputRevision: revision });
  });

  it('does not substitute an exact primary ZIP ARN for the CodeBuild resolved revision', async () => {
    const f = fixture();
    const deploy = f.findBuild('PortalDeploy');
    deploy.sourceVersion = sourceZipArn;
    delete deploy.resolvedSourceVersion;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: build-readback$/);
  });

  it('distinguishes a configured CodeBuild retry limit from evidence of an attempt', async () => {
    const f = fixture();
    f.findBuild('PortalBuild').autoRetryConfig = { autoRetryLimit: 2 };
    f.findBuild('PortalBindings').autoRetryConfig = { autoRetryLimit: 2, autoRetryNumber: 0 };
    f.findBuild('PortalDeploy').autoRetryConfig = { autoRetryNumber: 0 };
    f.current.stageStates![0].retryStageMetadata = { autoStageRetryAttempt: 0, manualStageRetryAttempt: 0 };
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({ kind: 'pipeline-routing-only' });
  });

  it.each<[string, string, NonNullable<Build['autoRetryConfig']>]>([
    ['attempt number', 'PortalBuild', { autoRetryNumber: 1 }],
    ['previous build ARN', 'PortalBindings', { autoRetryNumber: 0, previousAutoRetry: buildArn(buildId('PortalBindingsProject', 102)) }],
    ['next build ARN', 'PortalDeploy', { nextAutoRetry: buildArn(buildId('PortalDeployProject', 102)) }],
    ['malformed attempt number', 'PortalBuild', { autoRetryNumber: -1 }],
  ])('denies CodeBuild retry evidence (%s on %s) even without duplicate action history', async (_signal, action, retry) => {
    const f = fixture();
    f.findBuild(action).autoRetryConfig = retry;
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: build-readback$/);
  });

  type Stage = NonNullable<GetPipelineStateCommandOutput['stageStates']>[number];
  it.each<[string, string, NonNullable<Stage['retryStageMetadata']>]>([
    ['auto retry count', 'Portal', { autoStageRetryAttempt: 1 }],
    ['manual retry count', 'Foundation', { manualStageRetryAttempt: 2 }],
    ['retry trigger alone', 'Source', { latestRetryTrigger: 'ManualStageRetry' }],
    ['malformed count', 'Portal', { manualStageRetryAttempt: -1 }],
  ])('denies %s in the %s stage for this execution even without duplicate action history', async (_signal, stageName, retry) => {
    const f = fixture();
    if (stageName === 'Portal') f.current.stageStates![0].retryStageMetadata = retry;
    else f.current.stageStates!.push({ stageName, latestExecution: { pipelineExecutionId: executionId, status: 'Succeeded' }, retryStageMetadata: retry });
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: current-deploy$/);
  });

  it('does not apply stage retry metadata tied to a known different pipeline execution', async () => {
    const f = fixture();
    f.current.stageStates!.push({ stageName: 'Source', latestExecution: { pipelineExecutionId: uuid(101), status: 'Succeeded' },
      retryStageMetadata: { manualStageRetryAttempt: 1 } });
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({ kind: 'pipeline-routing-only' });
  });

  it('denies relevant stage retry metadata that cannot be attributed to another execution', async () => {
    const f = fixture();
    f.current.stageStates!.push({ stageName: 'Foundation', retryStageMetadata: { latestRetryTrigger: 'AutomatedStageRetry' } });
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: current-deploy$/);
  });

  it.each([[true, false], [false, true], [true, true]])(
    'normalizes scoped CodeBuild ARNs in history (%s) and current state (%s) to the same build IDs', async (historyArn, stateArn) => {
      const f = fixture();
      if (historyArn) for (const action of portalActions) f.row(action).output!.executionResult!.externalExecutionId = f.findBuild(action).arn;
      if (stateArn) f.current.stageStates![0].actionStates![0].latestExecution!.externalExecutionId = f.pin.currentDeployBuildArn;
      await expect(readPortalPipelineProvenance(f.pin, f.clients)).resolves.toMatchObject({ deploy: { buildArn: f.pin.currentDeployBuildArn } });
      expect(f.requests.filter((c) => c instanceof BatchGetBuildsCommand).map((c) => c.input)).toEqual([{ ids: [
        buildId('PortalBuildProject', 6), buildId('PortalBindingsProject', 7), buildId('PortalDeployProject', 8),
      ] }]);
    },
  );

  it.each([['account', account, '444455556666'], ['Region', region, 'us-east-1'], ['project', 'PortalDeployProject', 'PortalDeployProjectOther'],
    ['trailing newline', uuid(58), `${uuid(58)}\n`], ['other build ARN', uuid(58), uuid(59)],
  ])('denies a nonmatching native ARN (%s) whether reported by history or current state', async (_label, from, to) => {
    for (const current of [false, true]) {
      const f = fixture();
      const id = f.pin.currentDeployBuildArn.replace(from, to);
      if (current) f.current.stageStates![0].actionStates![0].latestExecution!.externalExecutionId = id;
      else f.row('PortalDeploy').output!.executionResult!.externalExecutionId = id;
      await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: (build-readback|current-deploy)$/);
    }
  });

  const explicitSourceRole = `arn:aws:iam::${account}:role/scoped/OrgSourceRole`;
  it.each<[string, boolean, string | undefined, boolean]>([
    ['allows omitted inherited role', false, undefined, true],
    ['allows matching inherited role', false, role, true],
    ['denies different inherited role', false, explicitSourceRole, false],
    ['allows matching scoped explicit role', true, explicitSourceRole, true],
    ['denies omitted explicit role', true, undefined, false],
    ['denies inherited pipeline role in place of explicit role', true, role, false],
    ['denies foreign same-name role in place of explicit role', true, explicitSourceRole.replace(account, '444455556666'), false],
  ])('%s in native action history', async (_label, explicit, reportedRole, admitted) => {
    const f = fixture();
    if (explicit) {
      f.graph.pipeline!.stages![0].actions![0].roleArn = explicitSourceRole;
      f.repinGraph();
    }
    f.row('organization_main').input!.roleArn = reportedRole;
    const result = readPortalPipelineProvenance(f.pin, f.clients);
    if (admitted) await expect(result).resolves.toMatchObject({ kind: 'pipeline-routing-only' });
    else await expect(result).rejects.toThrow(/^portal pipeline provenance: action-history$/);
  });

  it.each<[string, (f: Fixture) => void]>([
    ['a foreign pipeline pin', (f) => { f.pin.pipelineArn = pipelineArn.replace(account, '444455556666'); }],
    ['a foreign pipeline ARN reply', (f) => { f.graph.metadata!.pipelineArn = pipelineArn.replace(region, 'us-east-1'); }],
    ['another execution', (f) => { f.execution.pipelineExecution!.pipelineExecutionId = uuid(101); }],
    ['an old/stopped execution', (f) => { f.execution.pipelineExecution!.status = 'Stopping'; }],
    ['a rollback execution', (f) => { f.execution.pipelineExecution!.executionType = 'ROLLBACK'; }],
    ['execution version drift', (f) => { f.execution.pipelineExecution!.pipelineVersion = 8; }],
    ['a modified historical declaration', (f) => { f.graph.pipeline!.stages![3].actions![1].configuration!.ProjectName = 'Replacement'; }],
    ['an unscoped historical source role', (f) => { f.graph.pipeline!.stages![0].actions![0].roleArn = role.replace(account, '444455556666'); f.repinGraph(); }],
    ['a different repository in the approved graph', (f) => { f.graph.pipeline!.stages![0].actions![0].configuration!.RepositoryName = 'other'; f.repinGraph(); }],
    ['a different branch at runtime', (f) => { f.row('organization_main').input!.resolvedConfiguration!.BranchName = 'preview'; }],
    ['a commit mismatch on the original source', (f) => { f.execution.pipelineExecution!.artifactRevisions![0].revisionId = 'f'.repeat(40); }],
    ['a source variable inconsistent with the revision', (f) => { f.row('organization_main').output!.outputVariables!.CommitId = 'f'.repeat(40); }],
    ['an extra revision entry', (f) => { f.execution.pipelineExecution!.artifactRevisions!.push({ name: 'Assembly', revisionId: revision }); }],
    ['a manual approval without success', (f) => { f.row('ApproveFoundation').status = 'Abandoned'; }],
    ['a missing Reconcile row', (f) => { f.actions.actionExecutionDetails = f.actions.actionExecutionDetails!.filter((r) => r.actionName !== 'Reconcile'); }],
    ['a Reconcile row with a different resolved project', (f) => { f.row('Reconcile').input!.resolvedConfiguration!.ProjectName = 'Replacement'; }],
    ['an unsuccessful Imports action', (f) => { f.row('ImportAccounts').status = 'Failed'; }],
    ['an Imports row without resolved routing', (f) => { delete f.row('ImportAccounts').input!.resolvedConfiguration; }],
    ['PortalBuild before Imports even in a pinned graph', (f) => {
      const [foundation, portal] = f.graph.pipeline!.stages!.slice(-2);
      foundation.actions!.push(portal.actions!.shift()!); f.repinGraph();
    }],
    ['a continuation page', (f) => { f.actions.nextToken = 'do-not-follow'; }],
    ['an empty continuation token', (f) => { f.actions.nextToken = ''; }],
    ['retry history even when latest succeeded', (f) => {
      f.actions.actionExecutionDetails!.push({ ...f.row('PortalBuild'), actionExecutionId: uuid(999), status: 'Failed' });
    }],
    ['a duplicate action execution ID', (f) => { f.row('PortalBindings').actionExecutionId = f.row('PortalBuild').actionExecutionId; }],
    ['a mismatched action version', (f) => { f.row('PortalDeploy').pipelineVersion = 6; }],
    ['a missing Build output', (f) => { delete f.row('PortalBuild').output!.outputArtifacts; }],
    ['a foreign artifact bucket', (f) => { f.row('PortalBindings').output!.outputArtifacts![0].s3location!.bucket = 'foreign'; }],
    ['two outputs resolving to the same location', (f) => {
      f.row('PortalBindings').output!.outputArtifacts![0].s3location!.key = 'execution/PortalRelease';
      f.row('PortalDeploy').input!.inputArtifacts!.find((a) => a.name === 'PortalProjection')!.s3location!.key = 'execution/PortalRelease';
    }],
    ['a Deploy input with the right label but a different key', (f) => { f.row('PortalDeploy').input!.inputArtifacts![0].s3location!.key = 'outside'; }],
    ['an extra Deploy input', (f) => { f.row('PortalDeploy').input!.inputArtifacts!.push(artifact('Assembly')); }],
    ['a pinned graph with the wrong primary source', (f) => { f.graph.pipeline!.stages!.at(-1)!.actions![2].configuration!.PrimarySource = 'PortalRelease'; f.repinGraph(); }],
    ['a resolved primary source pointing to Build', (f) => { f.row('PortalDeploy').input!.resolvedConfiguration!.PrimarySource = 'PortalRelease'; }],
    ['a foreign Deploy project in resolved configuration', (f) => { f.row('PortalDeploy').input!.resolvedConfiguration!.ProjectName = 'foreign'; }],
    ['an unreturned CodeBuild lookup', (f) => { f.buildReply.buildsNotFound = [f.findBuild('PortalBuild').id!]; }],
    ['duplicate Build readbacks', (f) => { f.buildReply.builds![0] = f.buildReply.builds![1]; }],
    ['a producer without CodeBuild success', (f) => { f.findBuild('PortalBuild').buildStatus = 'FAILED'; }],
    ['a binding producer from another initiator', (f) => { f.findBuild('PortalBindings').initiator = 'operator'; }],
    ['a CodeBuild ARN from another account', (f) => { f.findBuild('PortalDeploy').arn = f.findBuild('PortalDeploy').arn!.replace(account, '999988887777'); }],
    ['a different current runtime build pin', (f) => { f.pin.currentDeployBuildArn = buildArn(buildId('PortalDeployProject', 99)); }],
    ['a CodeBuild resolved revision absent despite sourceVersion matching', (f) => {
      delete f.findBuild('PortalDeploy').resolvedSourceVersion; f.findBuild('PortalDeploy').sourceVersion = revision;
    }],
    ['a different revision in the producer build record', (f) => { f.findBuild('PortalBuild').resolvedSourceVersion = 'f'.repeat(40); }],
    ['an already settled Deploy build', (f) => { f.findBuild('PortalDeploy').buildStatus = 'SUCCEEDED'; f.findBuild('PortalDeploy').buildComplete = true; }],
    ['an execution that stops during evidence collection', (f) => { f.stopAfterFirstRead(); }],
    ['a newer current stage execution', (f) => { f.current.stageStates![0].latestExecution!.pipelineExecutionId = uuid(103); }],
    ['a newer current Deploy action', (f) => { f.current.stageStates![0].actionStates![0].latestExecution!.actionExecutionId = uuid(103); }],
    ['a current pipeline graph version change', (f) => { f.current.pipelineVersion = 8; }],
  ])('denies %s', async (_label, tamper) => {
    const f = fixture(true);
    tamper(f);
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/portal pipeline provenance:/);
  });

  it('does not query unscoped pins or leak SDK errors', async () => {
    const f = fixture();
    await expect(readPortalPipelineProvenance({ ...f.pin, homeRegion: 'us-east-1' }, f.clients)).rejects.toThrow(/portal pipeline provenance:/);
    expect(f.requests).toEqual([]);
    f.clients.pipeline.send = (async () => { throw new Error('sensitive credential and endpoint detail'); }) as CodePipelineClient['send'];
    await expect(readPortalPipelineProvenance(f.pin, f.clients)).rejects.toThrow(/^portal pipeline provenance: native-read$/);
  });
});

function bindingsFixture(withImports = false, pinOverrides: { account?: string; installationId?: string } = {}) {
  const foundation = closedFoundationFixture();
  const f = fixture(withImports, 'bindings', {
    account: pinOverrides.account ?? foundation.orgInfraAccountId, region: foundation.installation.homeRegion,
    installationId: pinOverrides.installationId ?? foundation.installation.installationId,
  });
  const { currentDeployBuildArn: _deploy, ...commonPin } = f.pin;
  const pin = { ...commonPin, currentBindingsBuildArn: f.findBuild('PortalBindings').arn! };
  const currentAttempt = f.current.stageStates![0].actionStates![0].latestExecution!;
  return { ...f, foundation, pin, deployPin: f.pin, currentAttempt,
    repinGraph: () => { pin.approvedGraphSha256 = graphDigest(f.graph.pipeline); } };
}

function moveDeployToLaterStage(f: ReturnType<typeof bindingsFixture>) {
  // The pinned graph may declare Deploy as a separate stage, but no Deploy history exists yet.
  const stages = f.graph.pipeline!.stages!;
  const deploy = stages.at(-1)!.actions!.pop()!;
  stages.push({ name: 'Delivery', actions: [deploy] });
  f.repinGraph();
}

describe('active PortalBindings pipeline gate and closed host writer', () => {
  async function withOutput(run: (output: string) => Promise<void>) {
    const root = await fs.mkdtemp(join(tmpdir(), 'portal-bindings-host-'));
    try { await run(join(root, 'new-output')); } finally { await fs.rm(root, { recursive: true, force: true }); }
  }
  const write = (f: ReturnType<typeof bindingsFixture>, output: string, config: unknown = f.foundation.config) =>
    writeApprovedClosedPortalBindings(f.pin, config, { ...f.clients, ...f.foundation.clients }, output);

  it.each([false, true])('writes the closed projection only after the active gate succeeds (Imports %s)', async (imports) => {
    const f = bindingsFixture(imports);
    f.foundation.senders.managementSts.send.mockImplementationOnce(async () => {
      expect(f.requests.at(-1)).toBeInstanceOf(GetPipelineStateCommand);
      return { Account: f.foundation.installation.managementAccountId };
    });
    await withOutput(async (output) => {
      const result = await write(f, output);
      const file = join(output, 'bindings.json');
      const bytes = await fs.readFile(file);
      expect(JSON.parse(bytes.toString('utf8'))).toEqual({
        version: 1, mode: 'closed', installationId: 'org-forge:111111111111:o-example', orgInfraAccountId: '222222222222',
        homeRegion: 'us-west-2', revision, ownedStacks: {}, data: {
          version: 1, managementAccountId: '111111111111', orgInfraAccountId: '222222222222', homeRegion: 'us-west-2',
          organizationPipelineArn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline',
          projects: [{ key: 'payments', name: 'payments', environments: [{ key: 'beta', accountId: '666666666666' }] }], projectPipelines: [],
        },
      });
      expect(await fs.readdir(output)).toEqual(['bindings.json']);
      expect((await fs.stat(output)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect(result).toEqual({ name: 'ORG_FORGE_PORTAL_BINDINGS_SHA256', value: createHash('sha256').update(bytes).digest('hex') });
      expect(f.requests.filter((c) => c instanceof BatchGetBuildsCommand).map((c) => c.input)).toEqual([{ ids: [
        buildId('PortalBuildProject', imports ? 7 : 6), buildId('PortalBindingsProject', imports ? 8 : 7),
      ] }]);
    });
  });

  it.each(['omitted', 'empty', 'reported'] as const)('has no completed Bindings route or digest with %s active output', async (output) => {
    const f = bindingsFixture();
    f.row('PortalBindings').output!.outputArtifacts = output === 'omitted' ? undefined : output === 'empty' ? [] : [artifact('PortalProjection')];
    f.row('PortalBindings').output!.executionResult!.externalExecutionId = f.pin.currentBindingsBuildArn;
    f.currentAttempt.externalExecutionId = f.pin.currentBindingsBuildArn;
    f.findBuild('PortalBindings').sourceVersion = sourceZipArn;
    const evidence = await readPortalBindingsPipelineProvenance(f.pin, f.clients);
    expect(evidence).toEqual({ kind: 'bindings-routing-only', installationId: f.pin.installationId, orgInfraAccountId: f.pin.orgInfraAccountId,
      homeRegion: f.pin.homeRegion, pipelineArn: f.pin.pipelineArn, pipelineVersion: 7, pipelineExecutionId: executionId,
      approvedRevision: revision, actualInputRevision: revision,
      source: { ...artifact('OrganizationSource').s3location, artifactName: 'OrganizationSource', actionExecutionId: uuid(1) },
      build: { ...artifact('PortalRelease').s3location, artifactName: 'PortalRelease', actionExecutionId: uuid(6),
        producerBuildArn: f.findBuild('PortalBuild').arn },
      bindings: { actionExecutionId: uuid(7), buildArn: f.pin.currentBindingsBuildArn },
    });
    expect(f.requests.at(-1)).toBeInstanceOf(GetPipelineStateCommand);
  });

  it('does not allow active Bindings evidence or even an early export to stand in for Deploy', async () => {
    const f = bindingsFixture();
    f.row('PortalBindings').output!.outputArtifacts = [artifact('PortalProjection')];
    f.row('PortalBindings').output!.outputVariables = { ORG_FORGE_PORTAL_BINDINGS_SHA256: 'a'.repeat(64) };
    f.findBuild('PortalBindings').exportedEnvironmentVariables = [{ name: 'ORG_FORGE_PORTAL_BINDINGS_SHA256', value: 'a'.repeat(64) }];
    await expect(readPortalPipelineProvenance(f.deployPin, f.clients)).rejects.toThrow(/^portal pipeline provenance: action-history$/);
  });

  it('admits Bindings with a succeeded prefix, unrelated latest rows, and a later inbound execution but no started stage', async () => {
    const f = bindingsFixture();
    moveDeployToLaterStage(f);
    f.current.stageStates!.push(
      { stageName: 'Source', latestExecution: { pipelineExecutionId: uuid(400), status: 'Failed' } },
      { stageName: 'Foundation', latestExecution: { pipelineExecutionId: executionId, status: 'Succeeded' }, actionStates: [
        { actionName: 'ApproveFoundation', latestExecution: { actionExecutionId: uuid(401), status: 'Failed', errorDetails: { code: 'OtherAttempt' } } },
        { actionName: 'Reconcile', latestExecution: { actionExecutionId: f.row('Reconcile').actionExecutionId, status: 'Succeeded' } },
      ] },
      { stageName: 'Delivery', latestExecution: { pipelineExecutionId: uuid(402), status: 'Failed' },
        inboundExecutions: [{ pipelineExecutionId: executionId, status: 'InProgress' }] },
    );
    f.findBuild('PortalBuild').endTime = new Date(1);
    f.findBuild('PortalBindings').startTime = new Date(2);
    await withOutput(async (output) => {
      await expect(write(f, output)).resolves.toMatchObject({ name: 'ORG_FORGE_PORTAL_BINDINGS_SHA256' });
      await expect(fs.readdir(output)).resolves.toEqual(['bindings.json']);
    });
  });

  it.each<[string, (f: ReturnType<typeof bindingsFixture>) => void, string]>([
    ['parallel Build and Bindings', (f) => { f.graph.pipeline!.stages!.at(-1)!.actions![1].runOrder = 1; f.repinGraph(); }, 'historical-graph'],
    ['a parallel peer at the Bindings checkpoint', (f) => {
      const portal = f.graph.pipeline!.stages!.at(-1)!;
      portal.actions!.push({ ...portal.actions![1], name: 'UnstartedPeer', outputArtifacts: [] });
      f.repinGraph();
    }, 'historical-graph'],
    ['unpinned graph changes', (f) => { f.graph.pipeline!.roleArn += '-replacement'; }, 'historical-graph'],
    ['foreign source role', (f) => { f.graph.pipeline!.stages![0].actions![0].roleArn = role; f.repinGraph(); }, 'historical-graph'],
    ['non-main approved source', (f) => { f.graph.pipeline!.stages![0].actions![0].configuration!.BranchName = 'feature'; f.repinGraph(); }, 'source'],
    ['foreign resolved repository', (f) => { f.row('organization_main').input!.resolvedConfiguration!.RepositoryName = 'other'; }, 'source'],
    ['different source action revision', (f) => { f.row('organization_main').output!.outputVariables!.CommitId = 'f'.repeat(40); }, 'source'],
    ['different consumed source key', (f) => { f.row('PortalBindings').input!.inputArtifacts![0].s3location!.key = 'different'; }, 'artifact-routing'],
    ['different CodeBuild source ZIP', (f) => { f.findBuild('PortalBindings').sourceVersion = `${sourceZipArn}-other`; }, 'artifact-routing'],
    ['unsuccessful Synth', (f) => { f.row('Synth').status = 'Failed'; }, 'action-history'],
    ['unsuccessful approval', (f) => { f.row('ApproveFoundation').status = 'Abandoned'; }, 'action-history'],
    ['missing Reconcile', (f) => { f.actions.actionExecutionDetails = f.actions.actionExecutionDetails!.filter((row) => row.actionName !== 'Reconcile'); }, 'action-history'],
    ['unsuccessful Imports', (f) => { f.row('ImportAccounts').status = 'Failed'; }, 'action-history'],
    ['unfinished PortalBuild', (f) => { f.findBuild('PortalBuild').buildComplete = false; }, 'build-readback'],
    ['missing completed PortalBuild route', (f) => { delete f.row('PortalBuild').output!.outputArtifacts; }, 'artifact-routing'],
    ['history already exists for Deploy', (f) => { f.actions.actionExecutionDetails!.push({ actionName: 'PortalDeploy' }); }, 'action-history'],
    ['later history replaces a prerequisite', (f) => { f.row('Reconcile').actionName = 'PortalDeploy'; }, 'action-history'],
    ['repeated Bindings attempt', (f) => { f.actions.actionExecutionDetails!.push({ ...f.row('PortalBindings'), actionExecutionId: uuid(303), status: 'Failed' }); }, 'action-history'],
    ['paginated history', (f) => { f.actions.nextToken = 'secret-token'; }, 'action-history'],
    ['wrong active output name', (f) => { f.row('PortalBindings').output!.outputArtifacts = [artifact('PortalRelease')]; }, 'artifact-routing'],
    ['foreign active output bucket', (f) => { f.row('PortalBindings').output!.outputArtifacts = [{ name: 'PortalProjection', s3location: { bucket: 'other', key: 'x' } }]; }, 'artifact-routing'],
    ['aliased active output key', (f) => { f.row('PortalBindings').output!.outputArtifacts = [{ ...artifact('PortalBuild'), name: 'PortalProjection', s3location: artifact('PortalRelease').s3location }]; }, 'artifact-routing'],
    ['reported active output without a location', (f) => { f.row('PortalBindings').output!.outputArtifacts = [{ name: 'PortalProjection' }]; }, 'artifact-routing'],
    ['conflicting active CodeBuild readback', (f) => { f.findBuild('PortalBindings').buildStatus = 'SUCCEEDED'; f.findBuild('PortalBindings').buildComplete = true; }, 'build-readback'],
    ['a reported endTime for the active Bindings build', (f) => { f.findBuild('PortalBindings').endTime = new Date(1); }, 'build-readback'],
    ['a malformed reported endTime for the active Bindings build', (f) => { f.findBuild('PortalBindings').endTime = new Date(NaN); }, 'build-readback'],
    ['active CodeBuild retry', (f) => { f.findBuild('PortalBindings').autoRetryConfig = { autoRetryNumber: 1 }; }, 'build-readback'],
    ['different active revision', (f) => { f.findBuild('PortalBindings').resolvedSourceVersion = 'f'.repeat(40); }, 'build-readback'],
    ['missing active build readback', (f) => { f.buildReply.builds!.shift(); }, 'build-readback'],
    ['different trusted current build', (f) => { f.pin.currentBindingsBuildArn = f.findBuild('PortalBuild').arn!; }, 'current-bindings'],
    ['different current execution ID', (f) => { f.current.stageStates![0].latestExecution!.pipelineExecutionId = uuid(303); }, 'current-bindings'],
    ['different current attempt ID', (f) => { f.currentAttempt.actionExecutionId = uuid(303); }, 'current-bindings'],
    ['different current build ID', (f) => { f.currentAttempt.externalExecutionId = buildId('PortalBindingsProject', 99); }, 'current-bindings'],
    ['error details contradicting current in-progress status', (f) => { f.currentAttempt.errorDetails = { code: 'Failure', message: 'private detail' }; }, 'current-bindings'],
    ['a different current pipeline version', (f) => { f.current.pipelineVersion = 8; }, 'current-bindings'],
    ['current stage retry evidence', (f) => { f.current.stageStates![0].retryStageMetadata = { latestRetryTrigger: 'ManualStageRetry' }; }, 'current-bindings'],
    ['a failed Foundation stage for the pinned execution', (f) => {
      f.current.stageStates!.push({ stageName: 'Foundation', latestExecution: { pipelineExecutionId: executionId, status: 'Failed' } });
    }, 'current-bindings'],
    ['a still-running Source stage for the pinned execution', (f) => {
      f.current.stageStates!.push({ stageName: 'Source', latestExecution: { pipelineExecutionId: executionId, status: 'InProgress' } });
    }, 'current-bindings'],
    ['a succeeded active stage', (f) => { f.current.stageStates![0].latestExecution!.status = 'Succeeded'; }, 'current-bindings'],
    ['a started later stage for the pinned execution', (f) => {
      moveDeployToLaterStage(f);
      f.current.stageStates!.push({ stageName: 'Delivery', latestExecution: { pipelineExecutionId: executionId, status: 'InProgress' } });
    }, 'current-bindings'],
    ['a skipped later stage for the pinned execution', (f) => {
      moveDeployToLaterStage(f);
      f.current.stageStates!.push({ stageName: 'Delivery', latestExecution: { pipelineExecutionId: executionId, status: 'Skipped' } });
    }, 'current-bindings'],
    ['a failed latest Reconcile row with the pinned action execution ID', (f) => {
      f.current.stageStates!.push({ stageName: 'Foundation', latestExecution: { pipelineExecutionId: uuid(401), status: 'Succeeded' }, actionStates: [
        { actionName: 'Reconcile', latestExecution: { actionExecutionId: f.row('Reconcile').actionExecutionId, status: 'Failed' } },
      ] });
    }, 'current-bindings'],
    ['a latest PortalBuild row with the pinned action execution ID and contradictory error details', (f) => {
      f.current.stageStates![0].actionStates!.push({ actionName: 'PortalBuild', latestExecution: {
        actionExecutionId: f.row('PortalBuild').actionExecutionId, status: 'Succeeded', errorDetails: { code: 'Failure', message: 'private error' },
      } });
    }, 'current-bindings'],
    ['ambiguous current attempt', (f) => { f.current.stageStates![0].actionStates!.push(f.current.stageStates![0].actionStates![0]); }, 'current-bindings'],
    ['same execution stopped during collection', (f) => { f.stopAfterFirstRead(); }, 'execution'],
    ['native error with a sensitive message', (f) => { f.clients.pipeline.send = (async () => { throw new Error('sensitive endpoint'); }) as CodePipelineClient['send']; }, 'native-read'],
  ])('denies %s before management reads or output', async (_label, tamper, denial) => {
    const f = bindingsFixture(true);
    tamper(f);
    await withOutput(async (output) => {
      await expect(write(f, output)).rejects.toThrow(new RegExp(`^portal pipeline provenance: ${denial}$`));
      for (const sender of Object.values(f.foundation.senders)) expect(sender.send).not.toHaveBeenCalled();
      await expect(fs.readdir(dirname(output))).resolves.toEqual([]);
    });
  });

  it('rejects a Deploy-only pin before touching either set of clients', async () => {
    const f = bindingsFixture();
    await expect(readPortalBindingsPipelineProvenance(f.deployPin as unknown as typeof f.pin, f.clients))
      .rejects.toThrow(/^portal pipeline provenance: scope$/);
    expect(f.requests).toEqual([]);
  });

  it.each(['malformed config', 'disabled portal', 'omitted portal', 'different Region', 'throwing source accessor'])('rejects %s before either set of reads', async (invalid) => {
    const f = bindingsFixture();
    const config = invalid === 'malformed config' ? { organizationName: 'private diagnostic' }
      : invalid === 'disabled portal' ? { ...f.foundation.config, portal: { enabled: false } }
      : invalid === 'omitted portal' ? { ...f.foundation.config, portal: undefined }
      : invalid === 'different Region' ? { ...f.foundation.config, homeRegion: 'us-east-1' }
      : { ...f.foundation.config, get portal() { throw new Error('private diagnostic'); } };
    await withOutput(async (output) => {
      await expect(write(f, output, config)).rejects.toThrow(/^portal bindings host: config$/);
      expect(f.requests).toEqual([]);
      for (const sender of Object.values(f.foundation.senders)) expect(sender.send).not.toHaveBeenCalled();
      await expect(fs.readdir(dirname(output))).resolves.toEqual([]);
    });
  });

  it.each([{ installationId: 'org-forge:111111111111:o-other' }, { account: '333333333333' }])(
    'denies a valid closed projection for different pinned coordinates (%j)', async (different) => {
      const f = bindingsFixture(false, different);
      await withOutput(async (output) => {
        await expect(write(f, output)).rejects.toThrow(/^portal bindings host: coordinates$/);
        expect(f.foundation.senders.managementSts.send).toHaveBeenCalledOnce();
        await expect(fs.readdir(dirname(output))).resolves.toEqual([]);
      });
    },
  );

  it('does not leak raw management errors or write when native foundation readback fails', async () => {
    const f = bindingsFixture();
    f.foundation.senders.managementSts.send.mockRejectedValueOnce(new Error('sensitive endpoint and principal'));
    await withOutput(async (output) => {
      await expect(write(f, output)).rejects.toThrow(/^portal native foundation evidence is unavailable$/);
      await expect(fs.readdir(dirname(output))).resolves.toEqual([]);
    });
  });

  it('denies a relative output before any reads and never reuses a prior private artifact', async () => {
    const f = bindingsFixture();
    await expect(write(f, 'relative-output')).rejects.toThrow(/^portal bindings artifact write failed$/);
    expect(f.requests).toEqual([]);
    await withOutput(async (output) => {
      await fs.mkdir(output, { mode: 0o700 });
      const binding = join(output, 'bindings.json');
      await fs.writeFile(binding, 'previous');
      await expect(write(f, output)).rejects.toThrow(/^portal bindings artifact write failed$/);
      await expect(fs.readFile(binding, 'utf8')).resolves.toBe('previous');
    });
  });
});

// Synthetic ZIP32 STORE, not a copy of produced assets or a live artifact.
function storeZip(names: string[], content = Buffer.from('fixture')) {
  const locals: Buffer[] = [];
  const members: Buffer[] = [];
  let offset = 0;
  for (const name of [...names].sort()) {
    const path = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(content), 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(path.length, 26);
    const member = Buffer.alloc(46);
    member.writeUInt32LE(0x02014b50);
    member.writeUInt16LE(0x0314, 4);
    local.copy(member, 6, 4);
    member.writeUInt32LE((name === 'run.sh' ? 0o100755 : 0o100644) * 0x10000, 38);
    member.writeUInt32LE(offset, 42);
    locals.push(local, path, content);
    members.push(member, path);
    offset += local.length + path.length + content.length;
  }
  const directory = Buffer.concat(members);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const producerVariables = {
  PortalBuild: 'ORG_FORGE_PORTAL_RELEASE_SHA256', PortalBindings: 'ORG_FORGE_PORTAL_BINDINGS_SHA256',
} as const;
type Producer = keyof typeof producerVariables;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = (value: unknown) => Buffer.from(` ${JSON.stringify(value, null, 2)}\n`);

function contentFixture() {
  const f = fixture();
  const pin = { ...f.pin, customTemplates: false, buildArtifactId: 'build-snapshot-1', bindingsArtifactId: 'binding-snapshot-2' };
  const coordinates = { installationId: pin.installationId, orgInfraAccountId: pin.orgInfraAccountId, homeRegion: pin.homeRegion };
  const templates = {
    regionalClosed: 'templates/regional-closed.json', regionalBoundClosed: 'templates/regional-bound-closed.json',
    regionalPayerClosed: 'templates/regional-payer-closed.json',
    regionalDefault: 'templates/regional-default.json', edgeDefault: 'templates/edge-default.json', managementReaders: 'templates/management-readers.json',
  };
  const files = new Map(Object.values(templates).map((path) => [path, jsonBytes({ Description: path,
    Resources: { Fixture: { Type: 'AWS::CloudFormation::WaitConditionHandle' } },
  })]));
  files.set('assets/auth.zip', storeZip(['index.cjs']));
  files.set('assets/static.zip', storeZip(['assets/index-Ab1.css', 'assets/index-Ab1.js', 'favicon.ico', 'index.html']));
  files.set('assets/python.zip', storeZip(['portal_api/__init__.py', 'portal_api/cost_reader.py', 'portal_api/init.py', 'portal_api/main.py',
    'pydantic_core/_pydantic_core.cpython-314-x86_64-linux-gnu.so', 'run.sh']));
  const writeRelease = () => files.set('release.json', jsonBytes({ ...coordinates, version: 1, revision, templates,
    artifacts: [...files].filter(([path]) => path !== 'release.json').map(([path, bytes]) => ({ path, sha256: sha256(bytes) })),
  }));
  writeRelease();
  const binding = { ...coordinates, version: 1, mode: 'closed', ownedStacks: {}, revision, data: {
    version: 1, managementAccountId: '123456789012', orgInfraAccountId: account, homeRegion: region, organizationPipelineArn: pipelineArn,
    projects: [{ key: 'sample', name: 'sample', environments: [] }], projectPipelines: [],
  } };
  const bindingFiles = new Map([['bindings.json', jsonBytes(binding)]]);
  const setNativeDigest = (producer: Producer, value: string) => {
    const name = producerVariables[producer];
    f.row(producer).output!.outputVariables = { [name]: value };
    f.findBuild(producer).exportedEnvironmentVariables = [{ name, value }];
  };
  setNativeDigest('PortalBuild', sha256(files.get('release.json')!));
  setNativeDigest('PortalBindings', sha256(bindingFiles.get('bindings.json')!));
  const reads: [string, string, number][] = [];
  const scratch = Buffer.alloc(16 * 1024);
  const reader = (kind: 'build' | 'bindings', immutableId: string, members: Map<string, Buffer>): PortalDeployArtifactReader => ({
    metadata: { kind, immutableId },
    async readFile(path, maxBytes) {
      reads.push([kind, path, maxBytes]);
      const bytes = members.get(path);
      if (!bytes) return;
      scratch.fill(0);
      scratch.set(bytes, 5);
      return scratch.subarray(5, 5 + bytes.length);
    },
  });
  const build = reader('build', pin.buildArtifactId, files);
  const bound = reader('bindings', pin.bindingsArtifactId, bindingFiles);
  return { ...f, pin, files, binding, bindingFiles, reads, build, bound, scratch, writeRelease, setNativeDigest,
    verify: () => verifyPortalPipelineDeployInput(pin, f.clients, build, bound) };
}

describe('portal local Deploy handoff (real roots, fake native senders)', () => {
  async function withLocalFixture(run: (f: ReturnType<typeof contentFixture>, roots: Parameters<typeof verifyPortalLocalPipelineDeployInput>[2]) => Promise<void>) {
    const f = contentFixture();
    // Keep exact-path fixtures away from potentially oversized system temp ancestors.
    const fixtureParent = await fs.realpath(fileURLToPath(new URL('../node_modules/', import.meta.url)));
    const temp = await fs.mkdtemp(join(fixtureParent, '.portal-local-handoff-'));
    try {
      // Paths/IDs deliberately have no relationship to native labels and S3 keys.
      const roots = {
        build: { rootPath: join(temp, 'one'), readScopeId: 'build-snapshot-1' },
        bindings: { rootPath: join(temp, 'two'), readScopeId: 'binding-snapshot-2' },
        primarySourceRoot: join(temp, 'three'),
      };
      for (const [root, files] of [[roots.build.rootPath, f.files], [roots.bindings.rootPath, f.bindingFiles]] as const) {
        for (const [path, bytes] of files) {
          const output = join(root, path);
          await fs.mkdir(dirname(output), { recursive: true });
          await fs.writeFile(output, bytes);
        }
      }
      await fs.mkdir(roots.primarySourceRoot);
      await run(f, roots);
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }

  it('returns the exact content-bound bytes without depending on disk after verification', async () => {
    await withLocalFixture(async (f, roots) => {
      const verified = await verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots);
      expect(verified.kind).toBe('pipeline-content-bound');
      expect(verified.routing.deploy.buildArn).toBe(f.pin.currentDeployBuildArn);
      expect(f.requests.at(-1)).toBeInstanceOf(GetPipelineStateCommand);
      await fs.rm(roots.build.rootPath, { recursive: true });
      await fs.rm(roots.bindings.rootPath, { recursive: true });
      for (const [path, bytes] of f.files) {
        const copy = verified.input.copyBuildFile(path);
        copy.fill(42);
        expect(Buffer.from(verified.input.copyBuildFile(path))).toEqual(bytes);
      }
      verified.input.copyBindingsFile().fill(42);
      expect(Buffer.from(verified.input.copyBindingsFile())).toEqual(f.bindingFiles.get('bindings.json'));
      expect(verified.input.copyBindings()).toEqual(f.binding);
    });
  });

  it('does not accept matching package bytes under a different caller-pinned scope ID', async () => {
    await withLocalFixture(async (f, roots) => {
      roots.build.readScopeId = 'wrong-build-snapshot';
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow(/artifact identity/);
    });
  });

  it('requires an independent primary-source root for this pipeline handoff', async () => {
    await withLocalFixture(async (f, { build, bindings }) => {
      const roots = { build, bindings, primarySourceRoot: undefined as unknown as string };
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow(/local portal artifact scopes/);
      expect(f.requests).toEqual([]);
    });
  });

  it.each(['omitted', 'disjoint'])('denies primary-source overlap even when the next accessor result is %s', async (mode) => {
    await withLocalFixture(async (f, { build, bindings, primarySourceRoot }) => {
      let checked = false;
      const roots = {
        build, bindings,
        get primarySourceRoot() {
          if (checked) return mode === 'disjoint' ? primarySourceRoot : undefined as unknown as string;
          checked = true;
          return build.rootPath;
        },
      };
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow(/local portal artifact scopes/);
      expect(f.requests).toEqual([]);
    });
  });

  it('does not fall back to package consistency when native producer exports are missing', async () => {
    await withLocalFixture(async (f, roots) => {
      delete f.findBuild('PortalBindings').exportedEnvironmentVariables;
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow(/producer-content/);
    });
  });

  it.each(['release.json', 'bindings.json', 'assets/auth.zip'])('denies uncorroborated local bytes for %s', async (path) => {
    await withLocalFixture(async (f, roots) => {
      const root = path === 'bindings.json' ? roots.bindings.rootPath : roots.build.rootPath;
      await fs.appendFile(join(root, path), ' ');
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow(path);
    });
  });

  it('denies an exact binding on the primary source tree rather than falling back there', async () => {
    await withLocalFixture(async (f, roots) => {
      const localBinding = join(roots.bindings.rootPath, 'bindings.json');
      const sourceBinding = join(roots.primarySourceRoot!, 'bindings.json');
      await fs.rename(localBinding, sourceBinding);
      await fs.symlink(sourceBinding, localBinding);
      await expect(verifyPortalLocalPipelineDeployInput(f.pin, f.clients, roots)).rejects.toThrow('unreadable portal artifact: bindings.json');
    });
  });
});

describe('portal pipeline producer content binding', () => {
  it.each(['assets/auth.zip', 'templates/regional-closed.json', 'templates/regional-payer-closed.json', 'bindings.json'])('publishes the exact retained %s without consulting the readers again', async (path) => {
    const f = contentFixture();
    const verified = await f.verify();
    const expected = (path === 'bindings.json' ? f.bindingFiles : f.files).get(path)!;
    const readCount = f.reads.length;
    f.files.clear();
    f.bindingFiles.clear();
    f.scratch.fill(0xff);
    const routing = verified.routing;
    const key = `org-forge/portal/published/v1/${routing.installationId}/${executionId}/${revision}/${path === 'bindings.json' ? 'private/bindings.json' : path}`;
    const checksumSHA256 = createHash('sha256').update(expected).digest('base64');
    let stored: Buffer | undefined;
    const sender = { send: async (command: unknown) => {
      if (command instanceof GetBucketVersioningCommand) return { $metadata: metadata, Status: 'Enabled' };
      if (command instanceof PutObjectCommand) {
        stored = Buffer.from(command.input.Body as Uint8Array);
        return { $metadata: metadata, VersionId: 'fixture-v1', ChecksumSHA256: checksumSHA256 };
      }
      if (!(command instanceof GetObjectCommand) || command.input.VersionId !== 'fixture-v1' || !stored) throw new Error('unexpected command');
      return { $metadata: metadata, VersionId: 'fixture-v1', ChecksumSHA256: checksumSHA256, ContentLength: stored.length, Body: Readable.from([stored]) };
    } } as Pick<S3Client, 'send'>;
    await expect(publishPortalObject(verified.input, path, sender, {
      organizationName: 'example', bucket: 'org-forge-artifacts-example-367cf13ced14', key,
      installationId: routing.installationId, orgInfraAccountId: routing.orgInfraAccountId, homeRegion: routing.homeRegion,
      pipelineExecutionId: routing.pipelineExecutionId, approvedRevision: routing.approvedRevision, customTemplates: f.pin.customTemplates,
      input: verified.input, sender,
    })).resolves.toMatchObject({ key, versionId: 'fixture-v1', checksumSHA256, contentLength: expected.length });
    expect(stored).toEqual(expected);
    expect(f.reads).toHaveLength(readCount);
  });

  it('returns only copies of the exact corroborated bytes from bounded reads of the correct scopes', async () => {
    const f = contentFixture();
    f.findBuild('PortalBuild').exportedEnvironmentVariables!.unshift({ name: 'OTHER', value: 'unrelated' });
    const verified = await f.verify();
    expect(verified.kind).toBe('pipeline-content-bound');
    expect(verified.routing).toMatchObject({ kind: 'pipeline-routing-only', pipelineExecutionId: executionId,
      build: { actionExecutionId: uuid(6), producerBuildArn: buildArn(buildId('PortalBuildProject', 6)) },
      bindings: { actionExecutionId: uuid(7), producerBuildArn: buildArn(buildId('PortalBindingsProject', 7)) },
    });
    f.scratch.fill(0xff);
    for (const [path, expected] of f.files) {
      const copy = verified.input.copyBuildFile(path);
      expect(Buffer.from(copy)).toEqual(expected);
      copy.fill(0);
      expect(Buffer.from(verified.input.copyBuildFile(path))).toEqual(expected);
    }
    expect(Buffer.from(verified.input.copyBindingsFile())).toEqual(f.bindingFiles.get('bindings.json'));
    expect(verified.input.copyBindings()).toEqual(f.binding);
    expect(() => verified.input.copyBuildFile('unverified.json')).toThrow(/not verified/);
    expect(f.reads).toEqual([
      ['build', 'release.json', 16 * 1024], ['bindings', 'bindings.json', 1024 * 1024],
      ...[...f.files.keys()].filter((path) => path.startsWith('templates/')).map((path) => ['build', path, 1024 * 1024]),
      ['build', 'assets/auth.zip', 8 * 1024 * 1024], ['build', 'assets/static.zip', 16 * 1024 * 1024],
      ['build', 'assets/python.zip', 64 * 1024 * 1024],
    ]);
  });

  type Fixture = ReturnType<typeof contentFixture>;
  const producerCases = Object.keys(producerVariables) as Producer[];
  describe.each(producerCases)('%s native evidence', (producer) => {
    it.each<[string, (f: Fixture, producer: Producer) => void]>([
      ['missing action output, even with matching Deploy evidence', (f, p) => {
        f.row('PortalDeploy').output!.outputVariables = f.row(p).output!.outputVariables;
        delete f.row(p).output!.outputVariables;
      }],
      ['missing build export, even with matching Deploy evidence', (f, p) => {
        const build = f.findBuild(p);
        f.findBuild('PortalDeploy').exportedEnvironmentVariables = build.exportedEnvironmentVariables;
        delete build.exportedEnvironmentVariables;
      }],
      ['only a matching build environment input', (f, p) => {
        const build = f.findBuild(p);
        const { name, value } = build.exportedEnvironmentVariables![0];
        build.environment = { type: 'LINUX_CONTAINER', image: 'fixture-image', computeType: 'BUILD_GENERAL1_SMALL',
          environmentVariables: [{ name, value, type: 'PLAINTEXT' }] };
        delete build.exportedEnvironmentVariables;
      }],
      ['repeated native export, even with identical values', (f, p) => {
        const exports = f.findBuild(p).exportedEnvironmentVariables!;
        exports.push({ ...exports[0] });
      }],
      ['disagreeing native values', (f, p) => { f.findBuild(p).exportedEnvironmentVariables![0].value = 'f'.repeat(64); }],
      ['same value under the wrong name', (f, p) => { f.findBuild(p).exportedEnvironmentVariables![0].name = `${producerVariables[p]}_OTHER`; }],
    ])('denies %s before artifact I/O', async (_label, change) => {
      const f = contentFixture();
      change(f, producer);
      await expect(f.verify()).rejects.toThrow(/^portal pipeline provenance: producer-content$/);
      expect(f.reads).toEqual([]);
    });

    it.each(['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), `${'a'.repeat(64)}\n`, 'g'.repeat(64)])(
      'rejects even matching malformed digest %j before artifact I/O', async (value) => {
        const f = contentFixture();
        f.setNativeDigest(producer, value);
        await expect(f.verify()).rejects.toThrow(/^portal pipeline provenance: producer-content$/);
        expect(f.reads).toEqual([]);
      },
    );
  });

  it.each<[string, (f: Fixture) => void, RegExp]>([
    ['unsuccessful producer action', (f) => { f.row('PortalBuild').status = 'Failed'; }, /action-history/],
    ['unsuccessful producer build', (f) => { f.findBuild('PortalBindings').buildStatus = 'FAILED'; }, /build-readback/],
    ['attempt returned under the wrong build ID', (f) => { f.findBuild('PortalBuild').id = buildId('PortalBuildProject', 99); }, /build-readback/],
    ['execution stopped during collection', (f) => { f.stopAfterFirstRead(); }, /execution/],
    ['unexpected reader ID', (f) => { f.bound.metadata.immutableId = 'other-snapshot'; }, /artifact identity/],
  ])('does not read bytes on %s despite matching digests', async (_label, change, denial) => {
    const f = contentFixture();
    change(f);
    await expect(f.verify()).rejects.toThrow(denial);
    expect(f.reads).toEqual([]);
  });

  it.each(['release.json', 'bindings.json'] as const)('denies byte-different %s before parsing either envelope or reading payloads', async (path) => {
    const f = contentFixture();
    const members = path === 'release.json' ? f.files : f.bindingFiles;
    const previouslyAnchored = members.get(path)!;
    members.set(path, Buffer.concat([previouslyAnchored, Buffer.from(' ')]));
    await expect(f.verify()).rejects.toThrow(`unreadable portal artifact: ${path}`);
    expect(f.reads.map(([, path]) => path)).toEqual(path === 'release.json' ? ['release.json'] : ['release.json', 'bindings.json']);

    // Invalid JSON with the wrong digest must still be denied by the byte check, not the parser.
    members.set(path, Buffer.from('invalid JSON'));
    await expect(f.verify()).rejects.toThrow(`unreadable portal artifact: ${path}`);
  });

  it('denies a self-consistent replacement manifest and payload before reading that payload', async () => {
    const f = contentFixture();
    f.files.set('assets/auth.zip', storeZip(['index.cjs'], Buffer.from('replacement fixture')));
    f.writeRelease();
    await expect(f.verify()).rejects.toThrow('unreadable portal artifact: release.json');
    expect(f.reads.map(([, path]) => path)).toEqual(['release.json']);
  });

  it('checks the bindings digest before parsing even a digest-matched malformed release', async () => {
    const f = contentFixture();
    const malformedRelease = '{"digest-matched-release-fixture":';
    const releaseBytes = Buffer.from(malformedRelease);
    f.files.set('release.json', releaseBytes);
    f.setNativeDigest('PortalBuild', sha256(releaseBytes));
    const mismatchedBindings = `${f.bindingFiles.get('bindings.json')!.toString('utf8')} `;
    f.bindingFiles.set('bindings.json', Buffer.from(mismatchedBindings));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      await expect(f.verify()).rejects.toThrow(/^unreadable portal artifact: bindings\.json$/);
      expect(parse.mock.calls.some(([value]) => value === malformedRelease || value === mismatchedBindings)).toBe(false);
      expect(f.reads).toEqual([['build', 'release.json', 16 * 1024], ['bindings', 'bindings.json', 1024 * 1024]]);
    } finally {
      parse.mockRestore();
    }
  });

  it('fails the payload digest check even when the native envelope digests and bytes match', async () => {
    const f = contentFixture();
    f.files.set('assets/auth.zip', storeZip(['index.cjs'], Buffer.from('replacement fixture')));
    await expect(f.verify()).rejects.toThrow('portal artifact digest mismatch: assets/auth.zip');
    expect(f.reads.at(-1)?.[1]).toBe('assets/auth.zip');
  });
});
