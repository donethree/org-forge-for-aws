import { CloudFormationClient, CreateChangeSetCommand, DeleteStackCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { CodePipelineClient, ListPipelineExecutionsCommand } from '@aws-sdk/client-codepipeline';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import { waitForCloudFormation } from '../bootstrap/change-sets.js';
import { ensureMemberCdkBootstrap } from '../bootstrap/ensure-cdk-bootstrap.js';
import type { runCommand } from '../bootstrap/run-command.js';
import type { DeploymentTarget } from './deployment-manifest.js';
import { deploymentTargetSchema } from './deployment-target.js';
import { deployTemplate } from './deploy-topology.js';
import type { DeploymentApplyDeps } from './apply-deployment.js';

export interface AccountDeploymentClients {
  cfn: CloudFormationClient;
  codepipeline: CodePipelineClient;
  env: NodeJS.ProcessEnv;
}

export function createDeploymentAdapter(input: {
  managementClient: CloudFormationClient; managementAccountId: string; homeRegion: string; installationId: string;
  assumeAccount(accountId: string, region: string): Promise<AccountDeploymentClients>;
  run: typeof runCommand;
  waitFor?: typeof waitForCloudFormation;
}): Pick<DeploymentApplyDeps, 'readTarget' | 'deployTarget' | 'deleteTarget' | 'waitDeleted' | 'runningExecutions' | 'bootstrapTarget'> {
  if (!input.installationId.startsWith(`org-forge:${input.managementAccountId}:o-`)) throw new Error('native deployment adapter installation mismatch');
  const cache = new Map<string, Promise<AccountDeploymentClients>>();
  const clients = async (raw: DeploymentTarget) => {
    const target = deploymentTargetSchema.parse(raw);
    if (target.kind === 'management') {
      if (target.accountId !== input.managementAccountId || target.region !== input.homeRegion) throw new Error('management target differs from bound home account/region');
      return { cfn: input.managementClient };
    }
    const key = `${target.accountId}/${target.region}`;
    if (!cache.has(key)) cache.set(key, input.assumeAccount(target.accountId, target.region));
    return cache.get(key)!;
  };
  const wait = input.waitFor ?? waitForCloudFormation;
  const assignmentOnly = (raw: DeploymentTarget) => {
    const t = deploymentTargetSchema.parse(raw);
    if (t.purpose !== 'assignments' || t.action !== 'delete') throw new Error('only an explicit assignment-only target may be deleted');
    return t;
  };
  return {
    async readTarget(target) { return createInventoryReader((await clients(target)).cfn).readStack(target.stackName); },
    async deployTarget(target, template) {
      if (target.purpose === 'inventory' || target.kind === 'bootstrap') throw new Error('inventory and toolkit use their dedicated native deployment paths');
      const { cfn } = await clients(target);
      await deployTemplate({
        async describeStacks(params) { const result = await cfn.send(new DescribeStacksCommand(params)); return { Stacks: result.Stacks }; },
        async createChangeSet(params) { return cfn.send(new CreateChangeSetCommand(params as never)); },
        async executeChangeSet(params) { return cfn.send(new ExecuteChangeSetCommand(params as never)); },
        async waitFor(state, params) { return wait(cfn, state, params); },
      }, { stackName: target.stackName, templateBody: JSON.stringify(template), tags: { 'org-forge:installation': input.installationId } });
    },
    async deleteTarget(raw) {
      const t = assignmentOnly(raw); const { cfn } = await clients(t);
      await cfn.send(new DeleteStackCommand({ StackName: t.stackName }));
    },
    async waitDeleted(raw) {
      const t = assignmentOnly(raw); await wait((await clients(t)).cfn, 'StackDeleteComplete', { StackName: t.stackName });
    },
    async runningExecutions(target, native) {
      const pipelines = Object.values(native.template.Resources).filter((r) => r.Type === 'AWS::CodePipeline::Pipeline');
      const name = pipelines[0]?.Properties?.Name;
      if (pipelines.length !== 1 || typeof name !== 'string' || !name) throw new Error('cannot inspect the exact native application pipeline name');
      const account = await clients(target);
      if (!('codepipeline' in account)) throw new Error('application execution inspection requires a member account client');
      const running: string[] = []; const seen = new Set<string>(); let token: string | undefined;
      do {
        const page = await account.codepipeline.send(new ListPipelineExecutionsCommand({ pipelineName: name, ...(token ? { nextToken: token } : {}) }));
        for (const execution of page.pipelineExecutionSummaries ?? []) {
          if (!execution.status || !['InProgress', 'Stopping', 'Stopped', 'Succeeded', 'Failed', 'Superseded', 'Cancelled'].includes(execution.status)) {
            throw new Error('unknown application pipeline execution state: inspect before deactivation');
          }
          if (['InProgress', 'Stopping'].includes(execution.status)) {
            if (!execution.pipelineExecutionId) throw new Error('missing running pipeline execution ID');
            running.push(execution.pipelineExecutionId);
          }
        }
        token = page.nextToken;
        if (token && seen.has(token)) throw new Error('CodePipeline repeated execution pagination token');
        if (token) seen.add(token);
      } while (token);
      return [...new Set(running)];
    },
    async bootstrapTarget(target) {
      if (target.kind !== 'bootstrap' || target.stackName !== 'CDKToolkit' || target.purpose !== 'baseline') throw new Error('only the known CDK toolkit bootstrap path is allowed');
      const account = await clients(target);
      if (!('env' in account)) throw new Error('toolkit bootstrap requires static member credentials');
      const env = { ...account.env, AWS_PROFILE: undefined, AWS_DEFAULT_PROFILE: undefined, AWS_ROLE_ARN: undefined,
        AWS_WEB_IDENTITY_TOKEN_FILE: undefined, AWS_REGION: target.region, AWS_DEFAULT_REGION: target.region };
      await ensureMemberCdkBootstrap({ run: input.run, cfn: {
        async describeStacks(params) { const result = await account.cfn.send(new DescribeStacksCommand(params)); return { Stacks: result.Stacks }; },
      } }, { accountId: target.accountId, region: target.region, memberEnv: env, installationId: input.installationId });
    },
  };
}
