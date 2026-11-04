import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { CodeCommitClient } from '@aws-sdk/client-codecommit';
import { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { normalizeCredentialChain, createCredentialProvider } from '../bootstrap/credentials.js';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { createInitializerAdapter } from './sdk-adapter.js';
import { initializeProject } from './initialize.js';
import type { InitializationRequest } from './types.js';

const targetSchema = z.object({
  installationId: z.string().regex(/^org-forge:\d{12}:o-[a-z0-9]+$/),
  projectKey: z.string().min(1),
  accountId: z.string().regex(/^\d{12}$/),
  region: z.string().refine((r) => SUPPORTED_REGIONS.has(r), 'unsupported delivery region'),
  stackName: z.string().min(1),
}).strict();

export interface InitializerCliInvocation {
  request: InitializationRequest;
  workRoot: string;
  credentialChainJson?: string;
  target: z.infer<typeof targetSchema>;
}

const REASONS = ['source-push', 'foundation-ready'] as const;

/** The initializer job context is fixed: only key/reason/commit vary, and the
 * key must equal the bound job target. Any other switch is refused. */
export function parseInitializerInvocation(argv: string[], env: NodeJS.ProcessEnv): InitializerCliInvocation {
  const raw = env.ORG_FORGE_DELIVERY_TARGET;
  if (!raw) throw new Error('delivery job context is missing ORG_FORGE_DELIVERY_TARGET');
  let targetInput: unknown;
  try { targetInput = JSON.parse(raw); } catch { throw new Error('ORG_FORGE_DELIVERY_TARGET must be canonical JSON'); }
  const target = targetSchema.parse(targetInput);
  const values = new Map<string, string>();
  const allowed = new Set(['--project-key', '--reason', '--commit']);
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!;
    if (!allowed.has(flag)) throw new Error(`unknown initializer switch ${flag}; accepted: ${[...allowed].join(' ')}`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`initializer switch ${flag} requires a value`);
    if (values.has(flag)) throw new Error(`initializer switch ${flag} was repeated`);
    values.set(flag, value);
  }
  if (!values.has('--project-key') || !values.has('--reason')) throw new Error('delivery initialization requires --project-key and --reason, and optionally --commit');
  const projectKey = values.get('--project-key')!;
  if (projectKey !== target.projectKey) throw new Error(`--project-key ${projectKey} is outside this initializer job's fixed context (${target.projectKey})`);
  const reason = values.get('--reason')!;
  if (!(REASONS as readonly string[]).includes(reason)) throw new Error('initializer reason must be source-push or foundation-ready');
  const commitId = values.get('--commit');
  if (commitId && !/^[a-f0-9]{40}$/.test(commitId)) throw new Error('--commit must be a concrete 40-hex CodeCommit commit SHA');
  return {
    request: { reason: reason as InitializationRequest['reason'], projectKey, commitId },
    target,
    workRoot: resolve(env.ORG_FORGE_DELIVERY_WORK_ROOT ?? join(tmpdir(), 'org-forge-initializer-work')),
  };
}

function initializerCredentialChain(env: NodeJS.ProcessEnv) {
  if (!env.ORG_FORGE_CREDENTIAL_CHAIN) return normalizeCredentialChain({ base: { kind: 'container' }, roles: [] });
  let parsed: unknown;
  try { parsed = JSON.parse(env.ORG_FORGE_CREDENTIAL_CHAIN); } catch { throw new Error('ORG_FORGE_CREDENTIAL_CHAIN must be canonical JSON'); }
  return normalizeCredentialChain(parsed);
}

/** Wiring glue only: real SDK clients on the A3 credential chain running the
 * same state machine the native phases run. No secrets are passed to children. */
export async function runInitializerCli(argv: string[], env: NodeJS.ProcessEnv, io: { stdout(message: string): void; stderr(message: string): void } = {
  stdout: (message) => console.log(message),
  stderr: (message) => console.error(message),
}): Promise<number> {
  try {
    const invocation = parseInitializerInvocation(argv, env);
    const chain = initializerCredentialChain(env);
    const credentials = createCredentialProvider(chain);
    const region = invocation.target.region;
    const sourceClients = {
      cloudformation: new CloudFormationClient({ region, credentials }),
      codecommit: new CodeCommitClient({ region, credentials }),
      codepipeline: new CodePipelineClient({ region, credentials }),
    };
    const regional = new Map<string, CloudFormationClient>();
    const deps = createInitializerAdapter({
      target: invocation.target,
      sourceClients,
      credentialChain: chain,
      workRoot: invocation.workRoot,
      regionalCloudFormation: async (dependent) => {
        const cached = regional.get(dependent);
        if (cached) return cached;
        const created = new CloudFormationClient({ region: dependent, credentials });
        regional.set(dependent, created);
        return created;
      },
    });
    const result = await initializeProject(deps, invocation.request);
    io.stdout(JSON.stringify(result));
    return 0;
  } catch (error) {
    io.stderr(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    return 1;
  }
}
