import { CloudFormationClient, CreateChangeSetCommand, DeleteStackCommand, DescribeStacksCommand, ExecuteChangeSetCommand } from '@aws-sdk/client-cloudformation';
import { CodePipelineClient, ListPipelineExecutionsCommand } from '@aws-sdk/client-codepipeline';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import { waitForCloudFormation } from '../bootstrap/change-sets.js';
import { ensureToolkit } from '../bootstrap/toolkit-deployment.js';
import { renderToolkitTemplate, type ToolkitSpec } from '../bootstrap/toolkit-template.js';
import { templateFingerprint } from '../inventory/manifest.js';
import type { DeploymentTarget } from './deployment-manifest.js';
import { deploymentTargetSchema } from './deployment-target.js';
import { deployTemplate } from './deploy-topology.js';
import type { DeploymentApplyDeps } from './apply-deployment.js';
import { validateDeploymentOwnership } from './deployment-ownership.js';

export interface AccountDeploymentClients {
  cfn: CloudFormationClient;
  codepipeline: CodePipelineClient;
}

export function createDeploymentAdapter(input: {
  managementClient: CloudFormationClient; managementAccountId: string; homeRegion: string; installationId: string;
  assumeAccount(accountId: string, region: string): Promise<AccountDeploymentClients>;
  toolkitSpec(target: DeploymentTarget): ToolkitSpec;
  waitFor?: typeof waitForCloudFormation;
}): Required<Pick<DeploymentApplyDeps, 'readTarget' | 'deployTarget' | 'deleteTarget' | 'waitDeleted' | 'runningExecutions' | 'bootstrapTarget'>> {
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
    async deployTarget(target, template, expectedStackId) {
      if (target.purpose === 'inventory' || target.kind === 'bootstrap') throw new Error('inventory and toolkit use their dedicated native deployment paths');
      const { cfn } = await clients(target);
      await deployTemplate({
        async describeStacks(params) { const result = await cfn.send(new DescribeStacksCommand(params)); return { Stacks: result.Stacks }; },
        async createChangeSet(params) { return cfn.send(new CreateChangeSetCommand(params as never)); },
        async executeChangeSet(params) { return cfn.send(new ExecuteChangeSetCommand(params as never)); },
        async waitFor(state, params) { return wait(cfn, state, params); },
      }, { stackName: target.stackName, templateBody: JSON.stringify(template),
        ownership: { installationId: input.installationId, accountId: target.accountId, region: target.region, expectedStackId },
        tags: { 'org-forge:installation': input.installationId,
        ...(target.projectKey ? { 'org-forge:project': target.projectKey } : {}) } });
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
    async bootstrapTarget(target, template, allowCreate, expectedStackId) {
      if (target.kind !== 'bootstrap' || target.purpose !== 'baseline') throw new Error('only a native toolkit bootstrap target is allowed');
      const spec = input.toolkitSpec(target);
      if (spec.stackName !== target.stackName || spec.accountId !== target.accountId || spec.region !== target.region || spec.installationId !== input.installationId ||
          templateFingerprint(renderToolkitTemplate(spec)) !== templateFingerprint(template)) throw new Error('toolkit spec disagrees with recorded native deployment intent');
      const account = await clients(target);
      const ownership = { installationId: input.installationId, accountId: target.accountId, region: target.region, expectedStackId };
      if (allowCreate !== (expectedStackId === null)) throw new Error('toolkit creation authorization disagrees with original ownership');
      let deployed = false;
      await ensureToolkit({ allowCreate, async read() {
        const native = await createInventoryReader(account.cfn).readStack(target.stackName);
        if (!deployed) validateDeploymentOwnership(native ? { StackId: native.stackId, StackName: native.stackName,
          Tags: Object.entries(native.tags).map(([Key, Value]) => ({ Key, Value })) } : null, target.stackName, ownership);
        return native;
      },
        async deploy(_spec, body) {
          await deployTemplate({
            async describeStacks(params) { return { Stacks: (await account.cfn.send(new DescribeStacksCommand(params))).Stacks }; },
            async createChangeSet(params) { return account.cfn.send(new CreateChangeSetCommand(params as never)); },
            async executeChangeSet(params) { return account.cfn.send(new ExecuteChangeSetCommand(params as never)); },
            async waitFor(state, params) { return wait(account.cfn, state, params); },
          }, { stackName: target.stackName, templateBody: JSON.stringify(body),
            ownership,
            tags: { 'org-forge:installation': input.installationId } });
          deployed = true;
        },
      }, spec);
    },
  };
}
