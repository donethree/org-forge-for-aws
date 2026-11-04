import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, test } from 'vitest';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createInitializerAdapter } from '../lib/project-delivery/sdk-adapter.js';
import { parseInitializerInvocation, runInitializerCli } from '../lib/project-delivery/initializer-cli.js';
import { deliveryContractDigest } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { deliveryAssemblyFixture, deliveryFixture } from './fixtures/delivery.js';

const sha = 'a'.repeat(40);
type Handler = (input: any) => any;
type Request = { command: string; input: any };

function makeFake(record: Request[], current: () => Record<string, Handler>) {
  return async (command: any) => {
    record.push({ command: command.constructor.name, input: command.input });
    const handler = current()[command.constructor.name];
    if (!handler) throw new Error(`unexpected ${command.constructor.name} request`);
    return handler(command.input);
  };
}
const cast = (fake: unknown) => fake as unknown as CloudFormationClient & CodeCommitClient & CodePipelineClient;

function fixture() {
  const contract = deliveryFixture().contract;
  const names = deliveryNames(contract.installationId, contract.projectKey);
  const target = { installationId: contract.installationId, projectKey: contract.projectKey, accountId: contract.source.accountId, region: contract.source.homeRegion, stackName: contract.source.foundationStackName };
  const root = mkdtempSync(join(tmpdir(), 'org-forge-adapter-'));
  const requests: { cfn: Request[]; codecommit: Request[]; codepipeline: Request[]; region: Map<string, Request[]> } = {
    cfn: [], codecommit: [], codepipeline: [], region: new Map(),
  };
  const handlers: { cfn: Record<string, Handler>; codecommit: Record<string, Handler>; codepipeline: Record<string, Handler>; region: Map<string, Record<string, Handler>> } = {
    cfn: {}, codecommit: {}, codepipeline: {}, region: new Map(),
  };
  const cfn = { send: makeFake(requests.cfn, () => handlers.cfn) };
  const codecommit = { send: makeFake(requests.codecommit, () => handlers.codecommit) };
  const codepipeline = { send: makeFake(requests.codepipeline, () => handlers.codepipeline) };
  const runs: { command: string; args: string[]; opts: any }[] = [];
  const state = { head: sha, dirt: '', failAt: '', failMessage: 'injected child failure' };
  const run = async (command: string, args: string[], opts: any) => {
    runs.push({ command, args, opts });
    if (state.failAt && args.includes(state.failAt)) {
      state.failAt = '';
      throw new Error(state.failMessage);
    }
    if (args.includes('clone')) {
      const directory = args.at(-1)!;
      writeFileSync(join(directory, 'pinned'), state.head);
      return { stdout: '', exitCode: 0 };
    }
    if (args.includes('status')) return { stdout: state.dirt, exitCode: 0 };
    if (args.includes('HEAD')) return { stdout: `${state.head}\n`, exitCode: 0 };
    return { stdout: '', exitCode: 0 };
  };
  const adapter = createInitializerAdapter({
    target,
    sourceClients: { cloudformation: cast(cfn), codecommit: cast(codecommit), codepipeline: cast(codepipeline) },
    credentialChain: { base: { kind: 'container' }, roles: [] },
    workRoot: root,
    regionalCloudFormation: async (region) => {
      let record = requests.region.get(region);
      if (!record) { record = []; requests.region.set(region, record); }
      if (!handlers.region.has(region)) handlers.region.set(region, {});
      return cast({ send: makeFake(record, () => handlers.region.get(region) ?? {}) });
    },
    run,
  });
  return { contract, names, target, root, requests, handlers, runs, state, adapter, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('readContract serves one bound project through exact bounded native reads', async () => {
  const data = fixture();
  try {
    const digest = deliveryContractDigest(data.contract);
    const stackId = `arn:aws:cloudformation:${data.contract.source.homeRegion}:${data.contract.source.accountId}:stack/${data.contract.source.foundationStackName}/stack-id`;
    data.handlers.cfn = {
      DescribeStacksCommand: (input: any) => {
        expect(input).toEqual({ StackName: data.contract.source.foundationStackName });
        return { Stacks: [{ StackName: data.contract.source.foundationStackName, StackId: stackId, StackStatus: 'UPDATE_COMPLETE',
          Outputs: [{ OutputKey: 'OrgForgeDeliveryContract', OutputValue: JSON.stringify(data.contract) }, { OutputKey: 'OrgForgeDeliveryContractDigest', OutputValue: digest }],
          Tags: [{ Key: 'org-forge:installation', Value: data.contract.installationId }, { Key: 'org-forge:project', Value: data.contract.projectKey }] }] };
      },
      GetTemplateCommand: (input: any) => {
        expect(input).toEqual({ StackName: stackId, TemplateStage: 'Original' });
        return { TemplateBody: JSON.stringify({ Resources: { AuthorRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: data.names.authorRoleName, Tags: [{ Key: 'org-forge:contract-revision', Value: digest }] } } } }) };
      },
      ListStackResourcesCommand: (input: any) => { expect(input).toEqual({ StackName: stackId }); return { StackResourceSummaries: [{ LogicalResourceId: 'AuthorRole', PhysicalResourceId: data.names.authorRoleName }] }; },
    };
    expect(await data.adapter.readContract(data.contract.projectKey)).toEqual(data.contract);
    await expect(data.adapter.readContract('other')).rejects.toThrow(/exactly one project contract/);  } finally { data.cleanup(); }
});

test('inspectInstalled maps native pipeline-stack states from bounded exact reads', async () => {
  const data = fixture();
  try {
    const cases: { status?: string; absent?: boolean; foreignTags?: boolean; want: string }[] = [
      { absent: true, want: 'absent' }, { status: 'DELETE_COMPLETE', want: 'absent' },
      { status: 'CREATE_COMPLETE', want: 'installed' }, { status: 'UPDATE_COMPLETE', want: 'installed' },
      { status: 'CREATE_IN_PROGRESS', want: 'in-progress' }, { status: 'UPDATE_ROLLBACK_IN_PROGRESS', want: 'in-progress' },
      { status: 'CREATE_FAILED', want: 'failed' }, { status: 'UPDATE_ROLLBACK_COMPLETE', want: 'failed' },
      { status: 'CREATE_COMPLETE', foreignTags: true, want: 'foreign' },
    ];
    for (const { status, absent, foreignTags, want } of cases) {
      data.handlers.cfn = {
        DescribeStacksCommand: (input: any) => {
          if (absent) throw Object.assign(new Error(`Stack with id ${input.StackName} does not exist`), { name: 'ValidationError' });
          expect(input).toEqual({ StackName: data.contract.pipeline.stackName });
          return { Stacks: [{ StackName: data.contract.pipeline.stackName, StackId: 'pipeline-stack-id', StackStatus: status!,
            Tags: foreignTags ? [{ Key: 'org-forge:installation', Value: 'someone-else' }] : [{ Key: 'org-forge:installation', Value: data.contract.installationId }, { Key: 'org-forge:project', Value: data.contract.projectKey }] }] };
        },
        GetTemplateCommand: () => ({ TemplateBody: JSON.stringify({ Resources: {} }) }),
        ListStackResourcesCommand: () => ({ StackResourceSummaries: [] }),
      };
      expect((await data.adapter.inspectInstalled(data.contract)).state).toBe(want);
    }
  } finally { data.cleanup(); }
});

test('getBranchHead is a bounded protected-branch GetBranch; missing is empty, denied propagates', async () => {
  const data = fixture();
  try {
    data.handlers.codecommit = {
      GetBranchCommand: (input: any) => {
        expect(input).toEqual({ repositoryName: data.contract.repository.name, branchName: data.contract.repository.branch });
        return { branch: { branchName: data.contract.repository.branch, commitId: sha } };
      },
    };
    expect(await data.adapter.getBranchHead({ repositoryName: data.contract.repository.name, branchName: data.contract.repository.branch })).toBe(sha);
    data.handlers.codecommit = { GetBranchCommand: () => { throw Object.assign(new Error('Branch does not exist'), { name: 'BranchDoesNotExistException' }); } };
    expect(await data.adapter.getBranchHead({ repositoryName: data.contract.repository.name, branchName: data.contract.repository.branch })).toBeNull();
    data.handlers.codecommit = { GetBranchCommand: () => { throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); } };
    await expect(data.adapter.getBranchHead({ repositoryName: data.contract.repository.name, branchName: data.contract.repository.branch })).rejects.toThrow('denied');
  } finally { data.cleanup(); }
});

test('startPipeline discovers the real CodeCommit action name and pins the commit override', async () => {
  const data = fixture();
  try {
    const sourceAction = { name: 'ProtectedMain', actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' }, configuration: { RepositoryName: data.contract.repository.name, BranchName: data.contract.repository.branch } };
    const definition = (sourceActions: any[]) => ({ pipeline: { name: data.contract.pipeline.name, stages: [
      { name: 'Source', actions: sourceActions },
      { name: 'Build', actions: [{ name: 'RunToolchain', actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' } }] },
    ] } });
    data.handlers.codepipeline = {
      GetPipelineCommand: (input: any) => { expect(input).toEqual({ name: data.contract.pipeline.name }); return definition([sourceAction]); },
      StartPipelineExecutionCommand: (input: any) => {
        expect(input).toEqual({ name: data.contract.pipeline.name, clientRequestToken: `org-forge-${data.contract.projectKey}-${sha}`,
          sourceRevisions: [{ actionName: 'ProtectedMain', revisionType: 'COMMIT_ID', revisionValue: sha }] });
        return { pipelineExecutionId: 'execution-one' };
      },
    };
    await expect(data.adapter.startPipeline(data.contract, sha)).resolves.toBeUndefined();
    data.handlers.codepipeline = { GetPipelineCommand: () => definition([sourceAction]), StartPipelineExecutionCommand: () => ({}) };
    await expect(data.adapter.startPipeline(data.contract, sha)).rejects.toThrow(/did not return an execution id/);
    data.handlers.codepipeline = { GetPipelineCommand: () => definition([{ ...sourceAction }, { name: 'ExtraSource', actionTypeId: sourceAction.actionTypeId }]) };
    await expect(data.adapter.startPipeline(data.contract, sha)).rejects.toThrow(/exactly one home-region CodeCommit source action/);
    data.handlers.codepipeline = { GetPipelineCommand: () => ({ pipeline: { name: data.contract.pipeline.name, stages: [{ name: 'Source', actions: [{ ...sourceAction, region: 'eu-west-1' }] }] } }) };
    await expect(data.adapter.startPipeline(data.contract, sha)).rejects.toThrow(/exactly one home-region CodeCommit source action/);
  } finally { data.cleanup(); }
});

test('checkout runs exact contained git commands on the session helper with private cleanup', async () => {
  const data = fixture();
  try {
    const handle = await data.adapter.checkout(data.contract, sha);
    expect(data.runs.length).toBe(5);
    const directory = data.runs[0]!.args.at(-1)!;
    expect(directory.startsWith(data.root)).toBe(true);
    expect(data.runs[0]).toEqual({ command: 'git', opts: expect.objectContaining({ cwd: data.root, env: expect.objectContaining({ GIT_TERMINAL_PROMPT: '0', AWS_PROFILE: 'org-forge-session' }) }),
      args: ['--literal-pathspecs', '-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true',
        'clone', '--no-checkout', '--single-branch', '--branch', data.contract.repository.branch, data.contract.repository.cloneUrl, directory] });
    expect(data.runs[0]!.opts.env.AWS_ACCESS_KEY_ID).toBeUndefined();
    for (const child of data.runs.slice(1)) expect(child.opts.cwd).toBe(directory);
    expect(data.runs[1]!.args).toEqual(['--literal-pathspecs', '-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true', 'rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`]);
    expect(data.runs[2]!.args).toEqual(['--literal-pathspecs', '-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true', 'checkout', '--detach', sha]);
    expect(data.runs[3]!.args.at(-1)).toBe('HEAD');
    expect(data.runs[4]!.args.at(-1)).toBe('--untracked-files=no');
    writeFileSync(join(directory, 'scratch'), 'bytes');
    await handle.cleanup();
    expect(existsSync(directory)).toBe(false);
    data.state.head = 'b'.repeat(40);
    await expect(data.adapter.checkout(data.contract, sha)).rejects.toThrow(/does not match the pinned revision/);
    data.state.head = sha; data.state.dirt = ' M dirty';
    await expect(data.adapter.checkout(data.contract, sha)).rejects.toThrow(/dirty/);
  } finally { data.cleanup(); }
});

test('a failed checkout removes its private directory; cleanup stays with the controller', async () => {
  const data = fixture();
  try {
    data.state.failAt = '--detach'; data.state.failMessage = 'detached checkout failed';
    await expect(data.adapter.checkout(data.contract, sha)).rejects.toThrow(/detached checkout failed/);
    const clone = data.runs.find((child) => child.args.includes('clone'))!;
    expect(existsSync(clone.args.at(-1)!)).toBe(false);
  } finally { data.cleanup(); }
});

test('deploy runs the exact validated stack IDs through the project CDK CLI and verifies real bindings', async () => {
  const data = fixture();
  try {
    const checkoutDirectory = mkdtempSync(join(data.root, 'checkout-'));
    mkdirSync(join(checkoutDirectory, 'cdk.out'), { recursive: true });
    deliveryAssemblyFixture(join(checkoutDirectory, 'cdk.out'), data.contract);
    data.handlers.region.set('eu-west-1', {
      DescribeStacksCommand: (input: any) => {
        expect(input).toEqual({ StackName: `${data.names.stackPrefix}Support` });
        return { Stacks: [{ StackName: input.StackName, StackId: 'support-id', StackStatus: 'CREATE_COMPLETE',
          Tags: [{ Key: 'org-forge:installation', Value: data.contract.installationId }, { Key: 'org-forge:project', Value: data.contract.projectKey }] }] };
      },
      GetTemplateCommand: (input: any) => { expect(input).toEqual({ StackName: 'support-id', TemplateStage: 'Original' }); return { TemplateBody: JSON.stringify({ Resources: {} }) }; },
      ListStackResourcesCommand: (input: any) => { expect(input).toEqual({ StackName: 'support-id' }); return { StackResourceSummaries: [] }; },
    });
    data.handlers.region.set(data.contract.source.homeRegion, {
      DescribeStacksCommand: (input: any) => {
        expect(input).toEqual({ StackName: data.contract.pipeline.stackName });
        return { Stacks: [{ StackName: input.StackName, StackId: 'pipeline-id', StackStatus: 'CREATE_COMPLETE',
          Tags: [{ Key: 'org-forge:installation', Value: data.contract.installationId }, { Key: 'org-forge:project', Value: data.contract.projectKey }] }] };
      },
      GetTemplateCommand: (input: any) => { expect(input).toEqual({ StackName: 'pipeline-id', TemplateStage: 'Original' }); return { TemplateBody: JSON.stringify({ Resources: { RunPipeline: { Type: 'AWS::CodePipeline::Pipeline' } } }) }; },
      ListStackResourcesCommand: (input: any) => { expect(input).toEqual({ StackName: 'pipeline-id' }); return { StackResourceSummaries: [{ LogicalResourceId: 'RunPipeline', PhysicalResourceId: data.contract.pipeline.name }] }; },
    });
    await expect(data.adapter.deploy(checkoutDirectory, ['Support', 'Pipeline'], data.contract)).resolves.toBeUndefined();
    const child = data.runs.find((run) => run.args.includes('deploy'))!;
    expect(child.opts.cwd).toBe(checkoutDirectory);
    expect(child.command).toBe('pnpm');
    expect(child.args).toEqual(['exec', 'cdk', 'deploy', '--app', join(checkoutDirectory, 'cdk.out'), '--require-approval', 'never',
      '--tags', `org-forge:installation=${data.contract.installationId}`, '--tags', `org-forge:project=${data.contract.projectKey}`, 'Support', 'Pipeline']);
    expect(child.opts.env.CDK_DISABLE_CLI_TELEMETRY).toBe('true');
    expect(child.opts.env.CDK_DISABLE_VERSION_CHECK).toBe('true');
    expect(child.opts.env.AWS_PROFILE).toBe('org-forge-session');
    expect(data.requests.region.get('eu-west-1')!.map((request) => request.command)).toEqual(['DescribeStacksCommand', 'GetTemplateCommand', 'ListStackResourcesCommand']);
    const missingBinding = {
      DescribeStacksCommand: () => ({ Stacks: [{ StackName: data.contract.pipeline.stackName, StackId: 'pipeline-id', StackStatus: 'CREATE_COMPLETE', Tags: [{ Key: 'org-forge:installation', Value: data.contract.installationId }, { Key: 'org-forge:project', Value: data.contract.projectKey }] }] }),
      GetTemplateCommand: () => ({ TemplateBody: JSON.stringify({ Resources: { RunPipeline: { Type: 'AWS::CodePipeline::Pipeline' } } }) }),
      ListStackResourcesCommand: () => ({ StackResourceSummaries: [{ LogicalResourceId: 'RunPipeline', PhysicalResourceId: 'foreign-pipeline-name' }] }),
    };
    data.handlers.region.set(data.contract.source.homeRegion, missingBinding);
    await expect(data.adapter.deploy(checkoutDirectory, ['Pipeline'], data.contract)).rejects.toThrow(/partial success.*retry initialization/i);
    await expect(data.adapter.deploy(checkoutDirectory, ['BetaApplication'], data.contract)).rejects.toThrow(/outside the validated source account/);
    await expect(data.adapter.deploy(checkoutDirectory, ['Missing'], data.contract)).rejects.toThrow(/not a validated source stack/);
    const outside = mkdtempSync(join(tmpdir(), 'org-forge-outside-'));
    try { await expect(data.adapter.deploy(outside, ['Support'], data.contract)).rejects.toThrow(/private initializer work root/); }
    finally { rmSync(outside, { recursive: true, force: true }); }
  } finally { data.cleanup(); }
});

test('initializer CLI binds only key/reason/commit from its fixed job context', async () => {
  const contract = deliveryFixture().contract;
  const env = { ORG_FORGE_DELIVERY_TARGET: JSON.stringify({ installationId: contract.installationId, projectKey: contract.projectKey, accountId: contract.source.accountId, region: contract.source.homeRegion, stackName: contract.source.foundationStackName }) };
  expect(parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'source-push', '--commit', sha], env).request)
    .toEqual({ reason: 'source-push', projectKey: contract.projectKey, commitId: sha });
  expect(parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'foundation-ready'], env).request)
    .toEqual({ reason: 'foundation-ready', projectKey: contract.projectKey });
  const pinned = parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'foundation-ready', '--commit', sha], env);
  expect(pinned.request.commitId).toBe(sha);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--bogus'], env))).rejects.toThrow(/unknown initializer switch/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation([], env))).rejects.toThrow(/requires --project-key/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'source-push'], {}))).rejects.toThrow(/ORG_FORGE_DELIVERY_TARGET/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--project-key', 'other', '--reason', 'foundation-ready'], env))).rejects.toThrow(/fixed context/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'weird'], env))).rejects.toThrow(/source-push or foundation-ready/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'source-push', '--commit', 'nope'], env))).rejects.toThrow(/40-hex/);
  await expect(Promise.resolve().then(() => parseInitializerInvocation(['--project-key', contract.projectKey, '--reason', 'foundation-ready', '--project-key', contract.projectKey], env))).rejects.toThrow(/repeated/);
  const errors: string[] = []; const outputs: string[] = [];
  expect(await runInitializerCli(['--unrelated'], env, { stdout: (message) => outputs.push(message), stderr: (message) => errors.push(message) })).toBe(1);
  expect(outputs).toEqual([]);
  expect(JSON.parse(errors[0]!).error).toMatch(/unknown initializer switch/);
});
