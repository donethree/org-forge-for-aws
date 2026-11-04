import { join } from 'node:path';
import { validateDeliveryAssembly } from './assembly.js';
import { deliveryContractDigest, parseDeliveryContract } from './contract.js';
import { selectInitialRevision, SupersededRevision } from './revision.js';
import type { runCommand } from '../bootstrap/run-command.js';
import type { InitializationRequest, InitializationResult, ProjectDeliveryContract } from './types.js';

export interface CheckoutHandle {
  directory: string;
  cleanup(): Promise<void>;
}

export type InstalledState = 'absent' | 'installed' | 'in-progress' | 'failed' | 'foreign';

export interface InitializationDeps {
  readContract(projectKey: string): Promise<ProjectDeliveryContract>;
  inspectInstalled(contract: ProjectDeliveryContract): Promise<{ state: InstalledState }>;
  getBranchHead(query: { repositoryName: string; branchName: string }): Promise<string | null>;
  checkout(contract: ProjectDeliveryContract, commitId: string): Promise<CheckoutHandle>;
  run: typeof runCommand;
  deploy(directory: string, stackIds: string[], contract: ProjectDeliveryContract): Promise<void>;
  startPipeline(contract: ProjectDeliveryContract, commitId: string): Promise<void>;
}

/** Synthesized once by the controller package next to the pinned source; project
 * scripts (install per lockfile, project CDK synth via its own cdk.json) always
 * run as bounded children — never inline in the controller process, never via
 * --all or management credentials. */
export const DELIVERY_ASSEMBLY_DIRECTORY = 'cdk.out';
const PROJECT_SCRIPT_TIMEOUT_MS = 600_000;

/** Map only the typed superseded exception; every other failure must surface to
 * the retry-aware caller instead of being turned into a positive skip. */
export async function initializeProject(deps: InitializationDeps, request: InitializationRequest): Promise<InitializationResult> {
  const contract = parseDeliveryContract(await deps.readContract(request.projectKey));
  if (contract.projectKey !== request.projectKey) throw new Error('initialization request project mapping mismatch');
  try {
    if (contract.state === 'inactive') return { status: 'inactive', projectKey: contract.projectKey };
    if (contract.state !== 'ready') throw new Error(`project ${contract.projectKey} delivery contract is ${contract.state}, not ready; wait for native ready publication and retry initialization`);
    const installed = (await deps.inspectInstalled(contract)).state;
    if (installed === 'installed') {
      const revision = await selectInitialRevision({ request, contract, getBranchHead: deps.getBranchHead });
      if (revision === null) throw new Error(`project ${contract.projectKey} delivery is installed but the protected branch is empty; inspect and recover the native install, then retry initialization`);
      if (request.reason === 'foundation-ready') {
        await deps.startPipeline(contract, revision);
        return { status: 'pipeline-started', projectKey: contract.projectKey, commitId: revision };
      }
      return { status: 'already-installed', projectKey: contract.projectKey, commitId: revision };
    }
    if (installed !== 'absent') {
      throw new Error(`project ${contract.projectKey} native delivery stack is in ${installed} state; inspect and recover it, then retry initialization (no source was checked out and no deployment was attempted)`);
    }
    const pinned = await selectInitialRevision({ request, contract, getBranchHead: deps.getBranchHead });
    if (pinned === null) return { status: 'awaiting-source', projectKey: contract.projectKey };
    return await installRevision(deps, contract, pinned);
  } catch (error) {
    if (error instanceof SupersededRevision) return { status: 'superseded', projectKey: contract.projectKey, commitId: error.commitId };
    throw error;
  }
}

async function installRevision(deps: InitializationDeps, contract: ProjectDeliveryContract, commitId: string): Promise<InitializationResult> {
  let checkout: CheckoutHandle | undefined;
  try {
    checkout = await bounded(deps.checkout(contract, commitId),
      `project ${contract.projectKey} initialization failed while checking out the pinned source; inspect the failure, then rerun initialization (a retry recovers partial state)`);
    await bounded(deps.run('pnpm', ['install', '--frozen-lockfile'], { cwd: checkout.directory, timeoutMs: PROJECT_SCRIPT_TIMEOUT_MS }),
      `project ${contract.projectKey} initialization failed during frozen dependency install; inspect the failure, then rerun initialization (a retry recovers partial state)`);
    const assemblyDirectory = join(checkout.directory, DELIVERY_ASSEMBLY_DIRECTORY);
    await bounded(deps.run('pnpm', ['exec', 'cdk', 'synth', '-o', DELIVERY_ASSEMBLY_DIRECTORY], { cwd: checkout.directory, timeoutMs: PROJECT_SCRIPT_TIMEOUT_MS }),
      `project ${contract.projectKey} initialization failed while synthesizing the pinned source app; inspect the failure, then rerun initialization (a retry recovers partial state)`);
    const { stackIds } = validateDeliveryAssembly({ assemblyDirectory, contract });
    const lastHead = await deps.getBranchHead({ repositoryName: contract.repository.name, branchName: contract.repository.branch });
    if (lastHead !== commitId) throw new SupersededRevision(contract.projectKey, commitId);
    const refresh = parseDeliveryContract(await deps.readContract(contract.projectKey));
    if (deliveryContractDigest(refresh) !== deliveryContractDigest(contract)) {
      throw new Error(`project ${contract.projectKey} delivery contract changed during initialization; inspect the changed revision, then retry initialization on a stable contract`);
    }
    await bounded(deps.deploy(checkout.directory, stackIds, contract),
      `project ${contract.projectKey} initial deployment failed; inspect the native deployment state and retry initialization (partial success may already be installed)`);
    const verified = (await deps.inspectInstalled(contract)).state;
    if (verified !== 'installed') {
      throw new Error(`project ${contract.projectKey} initial deployment verification reported ${verified}; inspect the native result, recover if needed (partial success may already be installed), and retry initialization`);
    }
    return { status: 'installed', projectKey: contract.projectKey, commitId };
  } finally {
    await checkout?.cleanup();
  }
}

async function bounded<T>(goal: Promise<T>, recovery: string): Promise<T> {
  try {
    return await goal;
  } catch (error) {
    throw new Error(`${recovery}: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}
