import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { GetBranchCommand, type CodeCommitClient } from '@aws-sdk/client-codecommit';
import { GetPipelineCommand, SourceRevisionType, StartPipelineExecutionCommand, type CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import type { OwnedStackSnapshot } from '../inventory/types.js';
import { withAwsCliSession } from '../bootstrap/cli-session.js';
import { runCommand } from '../bootstrap/run-command.js';
import { sourceGitEnv } from '../bootstrap/ensure-git-source.js';
import type { CredentialChain } from '../bootstrap/credentials.js';
import { parseDeliveryContract, readDeliveryContract } from './contract.js';
import { DELIVERY_ASSEMBLY_DIRECTORY, type CheckoutHandle, type InitializationDeps, type InstalledState } from './initialize.js';
import type { DeliveryContractTarget, ProjectDeliveryContract } from './types.js';

export interface InitializerSourceClients {
  cloudformation: CloudFormationClient;
  codecommit: CodeCommitClient;
  codepipeline: CodePipelineClient;
}

export interface InitializerAdapterInput {
  /** Fixed job context: the adapter is bound to exactly one project contract. */
  target: DeliveryContractTarget;
  sourceClients: InitializerSourceClients;
  credentialChain: CredentialChain;
  workRoot: string;
  regionalCloudFormation(region: string): Promise<CloudFormationClient>;
  /** Test seam only; production runs all project commands through runCommand. */
  run?: typeof runCommand;
}

const GIT_TIMEOUT_MS = 120_000;
const CDK_CHILD_TIMEOUT_MS = 900_000;
const SHA = /^[a-f0-9]{40}$/;
const COMPLETE_STACK_STATUSES = new Set(['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE']);

/** Real SDK requests bound to one project contract; no waiters longer than the
 * child commands they guard, and no fabricated action names. */
export function createInitializerAdapter(input: InitializerAdapterInput): InitializationDeps {
  if (!isAbsolute(input.workRoot)) throw new Error('initializer work root must be an absolute private directory');
  const runner = input.run ?? runCommand;
  const reader = () => createInventoryReader(input.sourceClients.cloudformation);
  return {
    async readContract(projectKey: string) {
      if (projectKey !== input.target.projectKey) throw new Error(`initializer is bound to exactly one project contract (${input.target.projectKey}); refusing ${projectKey}`);
      return readDeliveryContract({ target: input.target, readStack: (target) => reader().readStack(target.stackName) });
    },
    async inspectInstalled(contract) {
      const c = parseDeliveryContract(contract);
      const native = await reader().readStack(c.pipeline.stackName);
      return { state: mapInstalledState(native, c) };
    },
    async getBranchHead(query) {
      try {
        const branch = await input.sourceClients.codecommit.send(new GetBranchCommand({ repositoryName: query.repositoryName, branchName: query.branchName }));
        return branch.branch?.commitId ?? null;
      } catch (error) {
        if ((error as { name?: string }).name && ['BranchDoesNotExistException', 'RepositoryDoesNotExistException'].includes((error as { name: string }).name)) return null;
        throw error;
      }
    },
    async checkout(contract, commitId) {
      const c = parseDeliveryContract(contract);
      if (!SHA.test(commitId)) throw new Error('pinned checkout requires a concrete 40-hex CodeCommit commit');
      return withAwsCliSession(input.credentialChain, async (session) => {
        const directory = mkdtempSync(join(input.workRoot, 'checkout-'));
        try {
          const at = (cwd: string, args: string[]) => runner('git', ['--literal-pathspecs', '-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true', ...args], { cwd, env: sourceGitEnv(session), timeoutMs: GIT_TIMEOUT_MS });
          await at(input.workRoot, ['clone', '--no-checkout', '--single-branch', '--branch', c.repository.branch, c.repository.cloneUrl, directory]);
          await at(directory, ['rev-parse', '--verify', '--end-of-options', `${commitId}^{commit}`]);
          await at(directory, ['checkout', '--detach', commitId]);
          const head = (await at(directory, ['rev-parse', 'HEAD'])).stdout.trim();
          if (head !== commitId) throw new Error(`checked out head ${head} does not match the pinned revision ${commitId}`);
          if ((await at(directory, ['status', '--porcelain', '--untracked-files=no'])).stdout) throw new Error('checked-out pinned source tree is dirty');
          return { directory, cleanup: async (): Promise<void> => { rmSync(directory, { recursive: true, force: true }); } };
        } catch (error) {
          rmSync(directory, { recursive: true, force: true });
          throw error;
        }
      });
    },
    run: runner,
    async deploy(checkoutDirectory, stackIds, contract) {
      const c = parseDeliveryContract(contract);
      if (!Array.isArray(stackIds) || !stackIds.length || new Set(stackIds).size !== stackIds.length || stackIds.some((id) => typeof id !== 'string' || !id)) {
        throw new Error('deployment requires distinct validated stack IDs, never implicit --all');
      }
      const inside = relative(input.workRoot, checkoutDirectory);
      if (inside === '' || isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
        throw new Error('deployment refused outside the private initializer work root');
      }
      const assemblyDirectory = join(checkoutDirectory, DELIVERY_ASSEMBLY_DIRECTORY);
      const bindings = stackIds.map((id) => deploymentTarget(assemblyDirectory, id, c));
      return withAwsCliSession(input.credentialChain, async (session) => {
        await runner('pnpm', ['exec', 'cdk', 'deploy', '--app', assemblyDirectory, '--require-approval', 'never',
          '--tags', `org-forge:installation=${c.installationId}`, '--tags', `org-forge:project=${c.projectKey}`, ...stackIds],
        { cwd: checkoutDirectory, env: cdkChildEnv(session), timeoutMs: CDK_CHILD_TIMEOUT_MS });
      }).then(() => verifyBindings(input, bindings, c));
    },
    async startPipeline(contract, commitId) {
      const c = parseDeliveryContract(contract);
      if (!SHA.test(commitId)) throw new Error('pipeline start requires a concrete 40-hex protected-branch commit');
      const def = await input.sourceClients.codepipeline.send(new GetPipelineCommand({ name: c.pipeline.name }));
      if (def.pipeline?.name !== c.pipeline.name) throw new Error(`pipeline ${c.pipeline.name} resolved to a different native definition; inspect and retry initialization`);
      const actions = (def.pipeline.stages ?? []).flatMap((stage) => stage.actions ?? [])
        .filter((action) => action.actionTypeId?.category === 'Source' && action.actionTypeId?.provider === 'CodeCommit');
      const source = actions[0];
      if (actions.length !== 1 || !source?.name || source.region && source.region !== c.source.homeRegion) {
        throw new Error(`pipeline ${c.pipeline.name} must expose exactly one home-region CodeCommit source action`);
      }
      const start = await input.sourceClients.codepipeline.send(new StartPipelineExecutionCommand({
        name: c.pipeline.name,
        clientRequestToken: `org-forge-${c.projectKey}-${commitId}`,
        sourceRevisions: [{ actionName: source.name, revisionType: SourceRevisionType.COMMIT_ID, revisionValue: commitId }],
      }));
      if (!start.pipelineExecutionId) throw new Error(`pipeline ${c.pipeline.name} did not return an execution id for the pinned source revision; inspect and retry initialization`);
    },
  };
}

function mapInstalledState(native: OwnedStackSnapshot | null, c: ProjectDeliveryContract): InstalledState {
  if (!native) return 'absent';
  if (native.status === 'DELETE_COMPLETE') return 'absent';
  if (native.tags['org-forge:installation'] !== c.installationId || native.tags['org-forge:project'] !== c.projectKey) return 'foreign';
  if (COMPLETE_STACK_STATUSES.has(native.status)) return 'installed';
  if (/_IN_PROGRESS$/.test(native.status) || native.status === 'REVIEW_IN_PROGRESS') return 'in-progress';
  return 'failed';
}

function deploymentTarget(assemblyDirectory: string, artifactId: string, c: ProjectDeliveryContract): { stackName: string; region: string } {
  const manifestPath = join(assemblyDirectory, 'manifest.json');
  const stat = lstatSync(manifestPath);
  if (!stat.isFile() || stat.size > 1_048_576) throw new Error('pinned assembly manifest is missing or oversized for bounded deployment');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const artifact = manifest.artifacts?.[artifactId];
  if (!artifact || artifact.type !== 'aws:cloudformation:stack') throw new Error(`deployment artifact ${artifactId} is not a validated source stack`);
  const environment = /^aws:\/\/(\d{12})\/([a-z0-9-]+)$/.exec(artifact.environment ?? '');
  const name = artifact.properties?.stackName ?? artifactId;
  if (!environment || environment[1] !== c.source.accountId || !c.source.regions.includes(environment[2]) ||
      typeof name !== 'string' || !name.startsWith(c.pipeline.stackPrefix)) {
    throw new Error(`deployment artifact ${artifactId} sits outside the validated source account/region/stack namespace`);
  }
  return { stackName: name, region: environment[2] };
}

async function verifyBindings(input: InitializerAdapterInput, bindings: { stackName: string; region: string }[], c: ProjectDeliveryContract): Promise<void> {
  for (const binding of bindings) {
    const native = await createInventoryReader(await input.regionalCloudFormation(binding.region)).readStack(binding.stackName);
    const refusal = (detail: string): Error => new Error(`project ${c.projectKey} initial deployment verification failed for stack ${binding.stackName} in ${binding.region} (${detail}); inspect the native result, recover if needed (partial success may already be installed), and retry initialization`);
    if (!native) throw refusal('missing native stack');
    if (!COMPLETE_STACK_STATUSES.has(native.status)) throw refusal(`status ${native.status}`);
    if (native.tags['org-forge:installation'] !== c.installationId || native.tags['org-forge:project'] !== c.projectKey) throw refusal('ownership tags missing');
    if (binding.stackName === c.pipeline.stackName && !Object.values(native.physicalIds).includes(c.pipeline.name)) throw refusal('pipeline resource binding missing');
  }
}

function cdkChildEnv(session: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...sourceGitEnv(session), CDK_DISABLE_CLI_TELEMETRY: 'true', CDK_DISABLE_VERSION_CHECK: 'true' };
}
