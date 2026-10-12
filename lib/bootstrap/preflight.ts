import { resolveConfig } from '../config/generate.js';
import { validateOrganizationConfig } from '../config/schema.js';

export interface PreflightClients {
  sts: { getCallerIdentity(): Promise<{ Account: string }> };
  orgs: {
    describeOrganization(): Promise<{ FeatureSet: string }>;
    listRoots(): Promise<{ RootId: string }>;
  };
  sso: { listInstances(): Promise<{ InstanceArn?: string }[]> };
}

export interface PreflightOpts {
  generated?: unknown;
  callerAccountId?: string;
  nodeVersion?: string;
}

export interface PreflightResult {
  ok: boolean;
  warnings: string[];
  failures: string[];
  callerAccountId?: string;
  rootId?: string;
}

/** Read-only dry run. Makes zero mutating SDK calls — only the reads above. */
export async function runPreflight(
  unknownInput: unknown,
  clients: PreflightClients,
  opts: PreflightOpts = {},
): Promise<PreflightResult> {
  const warnings: string[] = [];
  const failures: string[] = [];

  let input;
  try {
    input = validateOrganizationConfig(unknownInput);
  } catch (error) {
    return { ok: false, warnings, failures: [`invalid organization config: ${error instanceof Error ? error.message : error}`] };
  }

  const nodeMajor = Number.parseInt((opts.nodeVersion ?? process.version).replace(/^v/, ''), 10);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    failures.push(`node >=22 required (running ${opts.nodeVersion ?? process.version})`);
  }
  if (!/^[a-z]{2}-[a-z-]+-\d+$/.test(input.homeRegion)) {
    failures.push(`homeRegion '${input.homeRegion}' does not look like an AWS region`);
  }

  let resolved;
  try {
    resolved = resolveConfig(input, opts.generated ?? null, { allowMissingGenerated: true });
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
    return { ok: false, warnings, failures };
  }

  const { Account: caller } = await clients.sts.getCallerIdentity();
  const callerAccountId = opts.callerAccountId ?? caller;
  const recorded = resolved.generated?.managementAccountId;
  if (recorded && recorded !== '' && callerAccountId !== recorded) {
    failures.push(`sts caller ${callerAccountId} is not the recorded management account ${recorded}`);
  }

  const org = await clients.orgs.describeOrganization();
  if (org.FeatureSet !== 'ALL') {
    failures.push(`organization feature set is '${org.FeatureSet}': ALL features required (SCPs, member accounts)`);
  }

  const roots = await clients.orgs.listRoots();
  if (!roots.RootId) {
    failures.push('could not discover organization root ID');
  }

  const instances = await clients.sso.listInstances();
  if (instances.length === 0) {
    warnings.push('no Identity Center organization instance found: enable it in the management console before access deployment (warn-only, never auto-created)');
  }

  for (const project of input.projects) {
    for (const env of [project.environments.beta, project.environments.prod, ...(project.environments.sandbox ?? [])]) {
      if (env && !env.email.endsWith(`@${input.accountEmail.domain}`)) {
        warnings.push(`project ${project.key}: ${env.accountName} email domain differs from accountEmail.domain`);
      }
    }
  }

  return { ok: failures.length === 0, warnings, failures, callerAccountId, rootId: roots.RootId || undefined };
}
