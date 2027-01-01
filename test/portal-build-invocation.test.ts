import { createHash } from 'node:crypto';
import {
  BatchGetBuildsCommand, BatchGetProjectsCommand, type BatchGetBuildsCommandOutput, type BatchGetProjectsCommandOutput,
  type CodeBuildClient,
} from '@aws-sdk/client-codebuild';
import { GetRoleCommand, type GetRoleCommandOutput, type IAMClient } from '@aws-sdk/client-iam';
import type { PipelineDeclaration } from '@aws-sdk/client-codepipeline';
import { GetCallerIdentityCommand, type GetCallerIdentityCommandOutput, type STSClient } from '@aws-sdk/client-sts';
import { describe, expect, it } from 'vitest';
import { verifyPortalBuildInvocation, type PortalBuildInvocationPin } from '../lib/portal/build-invocation.js';
import type { PortalBindingsPipelineProvenance, PortalPipelineProvenance } from '../lib/portal/pipeline-provenance.js';

const account = '222233334444';
const region = 'us-west-2';
const revision = 'a'.repeat(40);
const runId = '00000000-0000-4000-8000-000000000001';
const buildUuid = '00000000-0000-4000-8000-000000000002';
const actionId = '00000000-0000-4000-8000-000000000003';
const pipelineName = 'OrgForgeOrganizationPipeline';
const prefix = `arn:aws:codebuild:${region}:${account}:`;
const roleId = 'AROA123456789EXAMPLE1';
const path = '/service-role/portal/';
const spec = 'version: 0.2\nphases:\n  build:\n    commands:\n      - /opt/org-forge/host\n';
const image = `${account}.dkr.ecr.${region}.amazonaws.com/portal/host@sha256:${'b'.repeat(64)}`;
const key = `arn:aws:kms:${region}:${account}:key/00000000-0000-4000-8000-000000000004`;
const source = { bucket: 'org-forge-pipeline-fixture', key: 'OrgForge/Source/Exact.zip', artifactName: 'SourceZip', actionExecutionId: actionId };
const awsMetadata = { httpStatusCode: 200, requestId: '00000000-0000-4000-8000-000000000005' };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const graphDigest = (graph: PipelineDeclaration) => digest(JSON.stringify(graph, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value));

function fixture(action: 'PortalBindings' | 'PortalDeploy' = 'PortalBindings') {
  const projectName = `${action}Project`;
  const buildId = `${projectName}:${buildUuid}`;
  const projectArn = `${prefix}project/${projectName}`;
  const buildArn = `${prefix}build/${buildId}`;
  const roleName = `${action}Role`;
  const serviceRoleArn = `arn:aws:iam::${account}:role${path}${roleName}`;
  const logGroupName = `/aws/codebuild/${projectName}`;
  const pipelineArn = `arn:aws:codepipeline:${region}:${account}:${pipelineName}`;
  const codeBuild = { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' } as const;
  const graph: PipelineDeclaration = { name: pipelineName, version: 7, pipelineType: 'V2', executionMode: 'QUEUED',
    roleArn: `arn:aws:iam::${account}:role/Pipeline`, artifactStore: { type: 'S3', location: source.bucket }, stages: [
      { name: 'Source', actions: [{ name: 'Source', actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
        configuration: { RepositoryName: 'organization', BranchName: 'main' }, outputArtifacts: [{ name: 'SourceZip' }] }] },
      { name: 'Foundation', actions: [{ name: 'ApproveFoundation', actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' } },
        { name: 'Reconcile', actionTypeId: codeBuild, runOrder: 2, configuration: { ProjectName: 'Reconcile' }, inputArtifacts: [{ name: 'SourceZip' }] }] },
      { name: 'Portal', actions: [
        { name: 'PortalBuild', actionTypeId: codeBuild, runOrder: 1, configuration: { ProjectName: 'PortalBuildProject' },
          inputArtifacts: [{ name: 'SourceZip' }], outputArtifacts: [{ name: 'Release' }] },
        { name: 'PortalBindings', actionTypeId: codeBuild, runOrder: 2, configuration: { ProjectName: 'PortalBindingsProject' },
          inputArtifacts: [{ name: 'SourceZip' }], outputArtifacts: [{ name: 'Bindings' }] },
        { name: 'PortalDeploy', actionTypeId: codeBuild, runOrder: 3, configuration: { ProjectName: 'PortalDeployProject', PrimarySource: 'SourceZip' },
          inputArtifacts: [{ name: 'SourceZip' }, { name: 'Release' }, { name: 'Bindings' }] },
      ] },
    ] };
  const pipeline = { installationId: 'org-forge:111122223333:o-fixture', orgInfraAccountId: account,
    homeRegion: region, pipelineArn, pipelineVersion: 7, pipelineExecutionId: runId, approvedRevision: revision,
    approvedGraphSha256: graphDigest(graph) };
  const environment = { type: 'LINUX_CONTAINER', computeType: 'BUILD_GENERAL1_SMALL', image, imagePullCredentialsType: 'SERVICE_ROLE',
    environmentVariables: [{ name: 'PORTAL_LOG_LEVEL', type: 'PLAINTEXT', value: 'warning' }] } as const;
  const pin: PortalBuildInvocationPin = { approvedGraph: graph,
    project: { projectArn, serviceRoleArn, serviceRoleId: roleId, buildspecSha256: digest(spec), environment,
      timeoutInMinutes: 30, queuedTimeoutInMinutes: 15, encryptionKeyArn: key, logGroupName },
    ...(action === 'PortalBindings' ? { action, pipeline: { ...pipeline, currentBindingsBuildArn: buildArn } }
      : { action, pipeline: { ...pipeline, currentDeployBuildArn: buildArn } }),
  };
  const route = { installationId: pipeline.installationId, orgInfraAccountId: account, homeRegion: region, pipelineArn,
    pipelineVersion: 7, pipelineExecutionId: runId, approvedRevision: revision, actualInputRevision: revision, source: { ...source },
    build: { ...source, artifactName: 'Release', key: 'OrgForge/Release', producerBuildArn: `${prefix}build/PortalBuildProject:${buildUuid}` } };
  const active = { actionExecutionId: actionId, buildArn };
  const routing: PortalBindingsPipelineProvenance | PortalPipelineProvenance = action === 'PortalBindings'
    ? { ...route, kind: 'bindings-routing-only', bindings: active }
    : { ...route, kind: 'pipeline-routing-only', deploy: active,
      bindings: { ...source, artifactName: 'Bindings', key: 'OrgForge/Bindings', producerBuildArn: `${prefix}build/PortalBindingsProject:${buildUuid}` } };
  const settings = {
    serviceRole: serviceRoleArn, source: { type: 'CODEPIPELINE', buildspec: spec, gitCloneDepth: 1, insecureSsl: false },
    environment: { ...environment, environmentVariables: environment.environmentVariables.map((env) => ({ ...env })), privilegedMode: false },
    timeoutInMinutes: 30, queuedTimeoutInMinutes: 15, encryptionKey: key, cache: { type: 'NO_CACHE' },
    secondarySources: [], secondarySourceVersions: [], secondaryArtifacts: [], fileSystemLocations: [],
  } as const;
  const logs = { cloudWatchLogs: { status: 'ENABLED' }, s3Logs: { status: 'DISABLED' } } as const;
  const projects: BatchGetProjectsCommandOutput = { $metadata: { ...awsMetadata }, projectsNotFound: [], projects: [{
    ...structuredClone(settings), secondarySources: [], secondarySourceVersions: [], secondaryArtifacts: [], fileSystemLocations: [],
    arn: projectArn, name: projectName, artifacts: { type: 'CODEPIPELINE' }, projectVisibility: 'PRIVATE', autoRetryLimit: 0,
    created: new Date('2026-12-18T00:00:00Z'), lastModified: new Date('2026-12-19T00:00:00Z'),
    logsConfig: { ...structuredClone(logs), cloudWatchLogs: { status: 'ENABLED', groupName: logGroupName } },
  }] };
  const builds: BatchGetBuildsCommandOutput = { $metadata: { ...awsMetadata }, buildsNotFound: [], builds: [{
    ...structuredClone(settings), secondarySources: [], secondarySourceVersions: [], secondaryArtifacts: [], fileSystemLocations: [],
    arn: buildArn, id: buildId, projectName, initiator: `codepipeline/${pipelineName}`, resolvedSourceVersion: revision,
    sourceVersion: `arn:aws:s3:::${source.bucket}/${source.key}`, buildStatus: 'IN_PROGRESS', buildComplete: false,
    currentPhase: 'BUILD', buildNumber: 3, startTime: new Date('2026-12-20T12:00:00Z'),
    autoRetryConfig: { autoRetryNumber: 0, autoRetryLimit: 0 }, debugSession: { sessionEnabled: false },
    logs: { ...structuredClone(logs), groupName: logGroupName, streamName: 'opaque-log-stream',
      cloudWatchLogsArn: `arn:aws:logs:${region}:${account}:log-group:${logGroupName}:log-stream:opaque-log-stream` },
  }] };
  const trust = { Version: '2012-10-17', Statement: [{ Sid: 'CodeBuildOnly', Effect: 'Allow', Principal: { Service: 'codebuild.amazonaws.com' },
    Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': [account] }, ArnEquals: { 'aws:SourceArn': projectArn } } }] };
  const role: GetRoleCommandOutput = { $metadata: { ...awsMetadata }, Role: { RoleId: roleId, Arn: serviceRoleArn, RoleName: roleName,
    Path: path, CreateDate: new Date('2026-12-19T00:00:00Z'), AssumeRolePolicyDocument: encodeURIComponent(JSON.stringify(trust)) } };
  // The session label is deliberately unrelated to the build and stream IDs.
  const caller: GetCallerIdentityCommandOutput = { $metadata: { ...awsMetadata }, Account: account,
    Arn: `arn:aws:sts::${account}:assumed-role/${roleName}/opaque-session`, UserId: `${roleId}:opaque-session` };
  const calls: unknown[] = [];
  const clients = {
    build: { send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof BatchGetProjectsCommand) return projects;
      if (command instanceof BatchGetBuildsCommand) return builds;
      throw new Error('unexpected CodeBuild command');
    } } as Pick<CodeBuildClient, 'send'>,
    iam: { send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof GetRoleCommand) return role;
      throw new Error('unexpected IAM command');
    } } as Pick<IAMClient, 'send'>,
    callerSts: { send: async (command: unknown) => {
      calls.push(command);
      if (command instanceof GetCallerIdentityCommand) return caller;
      throw new Error('unexpected STS command');
    } } as Pick<STSClient, 'send'>,
  };
  return { pin, routing, graph, clients, calls, role, roleName, trust, caller, builds, projects, buildId, buildArn, projectArn,
    build: builds.builds![0], project: projects.projects![0] };
}

type Fixture = ReturnType<typeof fixture>;
type Case = [string, (f: Fixture) => void];
const verify = (f: Fixture) => verifyPortalBuildInvocation(f.pin, f.routing, f.clients);

describe('portal native CodeBuild invocation evidence', () => {
  it.each(['PortalBindings', 'PortalDeploy'] as const)('joins one approved %s attempt without attributing the STS session to it', async (action) => {
    const f = fixture(action);
    expect(await verify(f)).toEqual({ kind: 'project-and-role-evidence-only', stage: 'Portal', action, pipelineArn: f.pin.pipeline.pipelineArn,
      pipelineExecutionId: runId, pipelineVersion: 7, approvedGraphSha256: f.pin.pipeline.approvedGraphSha256, approvedRevision: revision,
      actionExecutionId: actionId, buildArn: f.buildArn, projectArn: f.projectArn, serviceRoleArn: f.role.Role!.Arn, serviceRoleId: roleId });
    expect(f.calls).toHaveLength(4);
    for (const [commandClass, input] of [
      [BatchGetProjectsCommand, { names: [f.projectArn] }], [BatchGetBuildsCommand, { ids: [f.buildId] }],
      [GetRoleCommand, { RoleName: f.roleName }], [GetCallerIdentityCommand, {}],
    ] as const) expect(f.calls.filter((call): call is InstanceType<typeof commandClass> => call instanceof commandClass).map((call) => call.input)).toEqual([input]);
  });

  it('accepts plain JSON, singleton IAM list spellings and exact StringEquals for both conditions', async () => {
    const f = fixture();
    f.role.Role!.AssumeRolePolicyDocument = JSON.stringify({ Version: '2012-10-17', Statement: { Effect: 'Allow',
      Principal: { Service: ['codebuild.amazonaws.com'] }, Action: ['sts:AssumeRole'],
      Condition: { StringEquals: { 'aws:SourceArn': f.projectArn, 'aws:SourceAccount': account } } } });
    await expect(verify(f)).resolves.toMatchObject({ kind: 'project-and-role-evidence-only' });
  });

  it('denies a sample-shaped primary Build.artifacts location even in the approved CodePipeline artifact store', async () => {
    const f = fixture('PortalBindings');
    const bucket = f.graph.artifactStore!.location;
    // The AWS batch-get-builds sample uses an S3 ARN and these BuildArtifacts members, not ProjectArtifacts.type.
    f.build.artifacts = {
      location: `arn:aws:s3:::${bucket}/${pipelineName}/Bindings/6DJsqQa`,
      md5sum: '', sha256sum: '', overrideArtifactName: false, encryptionDisabled: false,
    };
    await expect(verify(f)).rejects.toThrow(/^portal build invocation: attempt$/);

    // With only the location omitted, the same readback passes. The bucket/key prefix is not an exact output route.
    delete f.build.artifacts.location;
    await expect(verify(f)).resolves.toMatchObject({ kind: 'project-and-role-evidence-only' });
  });

  it.each<Case>([
    ['wrong execution', (f) => { f.routing = { ...f.routing, pipelineExecutionId: buildUuid }; }],
    ['wrong version', (f) => { f.routing = { ...f.routing, pipelineVersion: 8 }; }],
    ['wrong routing revision', (f) => { f.routing = { ...f.routing, actualInputRevision: 'c'.repeat(40) }; }],
    ['wrong routing phase', (f) => { f.routing = fixture('PortalDeploy').routing; }],
    ['another attempt of the project', (f) => { if (f.routing.kind === 'bindings-routing-only') f.routing = { ...f.routing,
      bindings: { ...f.routing.bindings, buildArn: f.buildArn.replace(buildUuid, runId) } }; }],
    ['different artifact-store bucket in handoff', (f) => { f.routing = { ...f.routing, source: { ...f.routing.source, bucket: 'other-bucket' } }; }],
    ['foreign build pin', (f) => { if (f.pin.action === 'PortalBindings') f.pin = { ...f.pin,
      pipeline: { ...f.pin.pipeline, currentBindingsBuildArn: f.buildArn.replace(account, '333344445555') } }; }],
    ['foreign project pin', (f) => { f.pin = { ...f.pin, project: { ...f.pin.project, projectArn: f.projectArn.replace(region, 'us-east-1') } }; }],
    ['foreign role pin', (f) => { f.pin = { ...f.pin, project: { ...f.pin.project,
      serviceRoleArn: f.pin.project.serviceRoleArn.replace(account, '333344445555') } }; }],
    ['partition mismatch on the pipeline', (f) => { f.pin = { ...f.pin, pipeline: { ...f.pin.pipeline, pipelineArn: 'arn:aws-cn:codepipeline:us-west-2:222233334444:OrgForgeOrganizationPipeline' } } as PortalBuildInvocationPin; }],
    ['extra unobserved override claim in the pin', (f) => { Object.assign(f.pin.project, { artifactsOverride: { type: 'CODEPIPELINE' } }); }],
    ['an unpinned graph', (f) => { f.graph.stages![2].actions![0].runOrder = 2; }],
  ])('denies %s before AWS send', async (_label, change) => {
    const f = fixture();
    change(f);
    await expect(verify(f)).rejects.toThrow(/portal build invocation: (scope|handoff|graph)/);
    expect(f.calls).toHaveLength(0);
  });

  it.each<[string, (graph: PipelineDeclaration) => void]>([
    ['moved stage', (g) => { g.stages![2].name = 'OtherPortal'; }],
    ['swapped project', (g) => { g.stages![2].actions![1].configuration!.ProjectName = 'PortalDeployProject'; }],
    ['duplicate project association', (g) => { g.stages![1].actions![1].configuration!.ProjectName = 'PortalBindingsProject'; }],
    ['alternate environment configuration', (g) => { g.stages![2].actions![1].configuration!.EnvironmentVariables = '[]'; }],
    ['batch configuration', (g) => { g.stages![2].actions![1].configuration!.BatchEnabled = 'true'; }],
    ['unobservable output mode', (g) => { g.stages![2].actions![1].configuration!.CombineArtifacts = 'true'; }],
  ])('denies incompatible approved graph: %s', async (_label, change) => {
    const f = fixture();
    change(f.graph);
    f.pin = { ...f.pin, pipeline: { ...f.pin.pipeline, approvedGraphSha256: graphDigest(f.graph) } } as PortalBuildInvocationPin;
    await expect(verify(f)).rejects.toThrow('portal build invocation: graph');
    expect(f.calls).toHaveLength(0);
  });

  it.each<Case>([
    ['project HTTP metadata', (f) => { f.projects.$metadata.httpStatusCode = undefined; }],
    ['build HTTP metadata', (f) => { f.builds.$metadata.httpStatusCode = 204; }],
    ['missing project', (f) => { f.projects.projects = undefined; }],
    ['project not-found result', (f) => { f.projects.projectsNotFound = [f.projectArn]; }],
    ['duplicate project', (f) => { f.projects.projects!.push(f.project); }],
    ['foreign project', (f) => { f.project.arn = f.projectArn.replace(account, '333344445555'); }],
    ['wrong project name', (f) => { f.project.name = 'UnapprovedProject'; }],
    ['missing build', (f) => { f.builds.builds = []; }],
    ['build not-found result', (f) => { f.builds.buildsNotFound = [f.buildId]; }],
    ['duplicate build', (f) => { f.builds.builds!.push(f.build); }],
    ['wrong build record project', (f) => { f.build.projectName = 'PortalDeployProject'; }],
    ['foreign build', (f) => { f.build.arn = f.buildArn.replace(region, 'us-east-1'); }],
    ['stale build ID', (f) => { f.build.id = f.buildId.replace(buildUuid, runId); }],
    ['inactive build', (f) => { f.build.buildStatus = 'STOPPED'; }],
    ['completed flag', (f) => { f.build.buildComplete = true; }],
    ['completed phase', (f) => { f.build.currentPhase = 'COMPLETED'; }],
    ['build end time', (f) => { f.build.endTime = new Date(); }],
    ['a completed phase entry inconsistent with the status', (f) => { f.build.phases = [{ phaseType: 'COMPLETED' }]; }],
    ['missing attempt start time', (f) => { delete f.build.startTime; }],
    ['missing project change time', (f) => { delete f.project.lastModified; }],
    ['project changed after the attempt started', (f) => { f.project.lastModified = new Date('2026-12-20T12:00:01Z'); }],
    ['role created after the attempt started', (f) => { f.role.Role!.CreateDate = new Date('2026-12-20T12:00:01Z'); }],
    ['wrong initiator', (f) => { f.build.initiator = 'local-user'; }],
    ['wrong resolved source', (f) => { f.build.resolvedSourceVersion = 'b'.repeat(40); }],
    ['missing resolved source', (f) => { delete f.build.resolvedSourceVersion; }],
    ['wrong S3 primary source', (f) => { f.build.sourceVersion = `arn:aws:s3:::${source.bucket}/other.zip`; }],
    ['project source-version setting', (f) => { f.project.sourceVersion = revision; }],
    ['retry attempt', (f) => { f.build.autoRetryConfig!.autoRetryNumber = 1; }],
    ['retry link', (f) => { f.build.autoRetryConfig!.previousAutoRetry = f.buildArn.replace(buildUuid, runId); }],
    ['unobserved retry limit', (f) => { delete f.build.autoRetryConfig; }],
    ['retry override', (f) => { f.build.autoRetryConfig!.autoRetryLimit = 1; }],
    ['retry project configuration', (f) => { f.project.autoRetryLimit = 1; }],
    ['batch attempt', (f) => { f.build.buildBatchArn = f.buildArn.replace(':build/', ':build-batch/'); }],
  ])('denies invalid native project or attempt: %s', async (_label, change) => {
    const f = fixture();
    change(f);
    await expect(verify(f)).rejects.toThrow(/portal build invocation: (project|attempt)/);
  });

  it.each<Case>([
    ['a shared mutable image tag in the pin', (f) => { f.pin = { ...f.pin, project: { ...f.pin.project,
      environment: { ...f.pin.project.environment, image: image.replace(/@sha256:.+/, ':latest') } } }; }],
    ['unapproved project image', (f) => { f.project.environment!.image = image.replace(/b$/, 'a'); }],
    ['unapproved attempt image', (f) => { f.build.environment!.image = image.replace(/b$/, 'a'); }],
    ['same unapproved buildspec in project and attempt', (f) => { f.project.source!.buildspec = f.build.source!.buildspec = `${spec}\n`; }],
    ['a path pinned as if it were inline', (f) => { f.project.source!.buildspec = f.build.source!.buildspec = 'buildspec.yml';
      f.pin = { ...f.pin, project: { ...f.pin.project, buildspecSha256: digest('buildspec.yml') } }; }],
    ['missing effective buildspec', (f) => { delete f.build.source!.buildspec; }],
    ['wrong effective source type', (f) => { f.build.source!.type = 'S3'; }],
    ['unused source override', (f) => { f.project.source!.auth = { type: 'OAUTH' }; }],
    ['effective git submodule override', (f) => { f.build.source!.gitSubmodulesConfig = { fetchSubmodules: true }; }],
    ['wrong project role', (f) => { f.project.serviceRole = f.roleName; }],
    ['wrong attempt role', (f) => { f.build.serviceRole = f.roleName; }],
    ['privileged project', (f) => { f.project.environment!.privilegedMode = true; }],
    ['privileged override', (f) => { f.build.environment!.privilegedMode = true; }],
    ['missing privilege proof', (f) => { delete f.build.environment!.privilegedMode; }],
    ['compute override', (f) => { f.build.environment!.computeType = 'BUILD_GENERAL1_MEDIUM'; }],
    ['effective host-kernel override', (f) => { f.build.environment!.hostKernel = 'LINUX_KERNEL_LATEST'; }],
    ['effective fleet override', (f) => { f.build.environment!.fleet = { fleetArn: `${prefix}fleet/some-fleet` }; }],
    ['registry credentials', (f) => { f.build.environment!.registryCredential = { credential: 'not-approved', credentialProvider: 'SECRETS_MANAGER' }; }],
    ['env value override', (f) => { f.build.environment!.environmentVariables![0].value = 'debug'; }],
    ['env type override', (f) => { f.build.environment!.environmentVariables![0].type = 'PARAMETER_STORE'; }],
    ['missing native env list', (f) => { delete f.build.environment!.environmentVariables; }],
    ['duplicate native env variable', (f) => { f.build.environment!.environmentVariables!.push({ ...f.build.environment!.environmentVariables![0] }); }],
    ['unapproved cache', (f) => { f.build.cache = { type: 'S3', location: 'unapproved/cache' }; }],
    ['unused cache settings', (f) => { f.project.cache!.location = 'unused/cache'; }],
    ['unexpected secondary source', (f) => { f.build.secondarySources = [{ type: 'S3', location: 'unapproved/input' }]; }],
    ['unexpected secondary artifact', (f) => { f.build.secondaryArtifacts = [{ location: 'arn:aws:s3:::unapproved/output' }]; }],
    ['unexpected filesystem', (f) => { f.build.fileSystemLocations = [{ type: 'EFS', location: 'unapproved:/' }]; }],
    ['project VPC configuration', (f) => { f.project.vpcConfig = { vpcId: 'vpc-00000000000000000' }; }],
    ['attempt network interface', (f) => { f.build.networkInterface = { networkInterfaceId: 'eni-00000000000000000' }; }],
    ['service role for public artifacts and logs', (f) => { f.project.resourceAccessRole = f.pin.project.serviceRoleArn; }],
    ['unapproved project artifact configuration', (f) => { f.project.artifacts!.type = 'S3'; }],
    ['effective artifact destination without a proof', (f) => { f.build.artifacts = { location: 'arn:aws:s3:::unapproved/output' }; }],
    ['artifact encryption disabled', (f) => { f.build.artifacts = { encryptionDisabled: true }; }],
    ['unapproved encryption key', (f) => { f.build.encryptionKey = key.replace(/4$/, '5'); }],
    ['build timeout override', (f) => { f.build.timeoutInMinutes = 60; }],
    ['queue timeout override', (f) => { f.build.queuedTimeoutInMinutes = 60; }],
    ['unobserved logging status', (f) => { delete f.build.logs!.s3Logs; }],
    ['effective S3 logging override', (f) => { f.build.logs!.s3Logs = { status: 'ENABLED', location: 'unapproved/logs' }; }],
    ['foreign CloudWatch log ARN', (f) => { f.build.logs!.cloudWatchLogsArn = f.build.logs!.cloudWatchLogsArn!.replace(account, '333344445555'); }],
    ['a contradictory nested log group', (f) => { f.build.logs!.cloudWatchLogs!.groupName = '/some/other/group'; }],
    ['unobserved debug setting', (f) => { delete f.build.debugSession; }],
    ['enabled debug session', (f) => { f.build.debugSession!.sessionEnabled = true; }],
  ])('denies effective-settings mismatch or an unsupported setting: %s', async (_label, change) => {
    const f = fixture();
    change(f);
    await expect(verify(f)).rejects.toThrow(/portal build invocation: (scope|project|attempt)/);
  });

  it.each<Case>([
    ['failed IAM response', (f) => { f.role.$metadata.httpStatusCode = 403; }],
    ['missing role', (f) => { delete f.role.Role; }],
    ['wrong role ARN', (f) => { f.role.Role!.Arn = f.pin.project.serviceRoleArn.replace(path, '/'); }],
    ['wrong role name', (f) => { f.role.Role!.RoleName = 'Other'; }],
    ['wrong role path', (f) => { f.role.Role!.Path = '/'; }],
    ['same-name replacement role with a matching caller', (f) => { f.role.Role!.RoleId = 'AROA123456789EXAMPLE2';
      f.caller.UserId = `${f.role.Role!.RoleId}:opaque-session`; }],
    ['absence of a trust document', (f) => { delete f.role.Role!.AssumeRolePolicyDocument; }],
    ['invalid RFC3986 document', (f) => { f.role.Role!.AssumeRolePolicyDocument = '%gg'; }],
    ['duplicate trust key', (f) => { f.role.Role!.AssumeRolePolicyDocument = JSON.stringify(f.trust).replace('"Effect":"Allow"', '"Effect":"Deny","Effect":"Allow"'); }],
    ['extra IAM principal', (f) => { Object.assign(f.trust.Statement[0].Principal, { AWS: `arn:aws:iam::${account}:root` }); }],
    ['second allow statement', (f) => { f.trust.Statement.push({ ...f.trust.Statement[0] }); }],
    ['wildcard project', (f) => { f.trust.Statement[0].Condition.ArnEquals['aws:SourceArn'] = `${prefix}project/*`; }],
    ['another project', (f) => { f.trust.Statement[0].Condition.ArnEquals['aws:SourceArn'] = `${prefix}project/Other`; }],
    ['another source account', (f) => { f.trust.Statement[0].Condition.StringEquals['aws:SourceAccount'] = ['333344445555']; }],
    ['missing exact source account', (f) => { Reflect.deleteProperty(f.trust.Statement[0].Condition, 'StringEquals'); }],
    ['IfExists weakening', (f) => { Object.assign(f.trust.Statement[0].Condition, { ArnEqualsIfExists: f.trust.Statement[0].Condition.ArnEquals });
      Reflect.deleteProperty(f.trust.Statement[0].Condition, 'ArnEquals'); }],
    ['wildcard assume action', (f) => { f.trust.Statement[0].Action = 'sts:*'; }],
  ])('denies unapproved IAM role or trust: %s', async (_label, change) => {
    const f = fixture();
    const oldDocument = f.role.Role!.AssumeRolePolicyDocument;
    change(f);
    if (f.role.Role?.AssumeRolePolicyDocument === oldDocument) f.role.Role!.AssumeRolePolicyDocument = encodeURIComponent(JSON.stringify(f.trust));
    await expect(verify(f)).rejects.toThrow('portal build invocation: role');
  });

  it.each<Case>([
    ['failed STS response', (f) => { f.caller.$metadata.httpStatusCode = undefined; }],
    ['wrong account', (f) => { f.caller.Account = '333344445555'; }],
    ['wrong principal partition', (f) => { f.caller.Arn = f.caller.Arn!.replace('arn:aws:', 'arn:aws-cn:'); }],
    ['wrong caller role', (f) => { f.caller.Arn = f.caller.Arn!.replace(f.roleName, 'UnapprovedRole'); }],
    ['wrong immutable ID', (f) => { f.caller.UserId = 'AROA123456789EXAMPLE2:opaque-session'; }],
    ['mismatching ARN and UserId session', (f) => { f.caller.UserId = `${roleId}:${buildUuid}`; }],
    ['caller-supplied IAM role string', (f) => { f.caller.Arn = f.pin.project.serviceRoleArn; }],
  ])('denies wrong actual caller identity: %s', async (_label, change) => {
    const f = fixture();
    change(f);
    await expect(verify(f)).rejects.toThrow('portal build invocation: caller');
  });

  it('redacts transport errors instead of exposing native payloads', async () => {
    const f = fixture();
    f.clients.callerSts.send = () => { throw new Error('sensitive transport details'); };
    await expect(verify(f)).rejects.toThrow(/^portal build invocation: native-read$/);
  });
});
