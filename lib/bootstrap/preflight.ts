import { fromIni } from '@aws-sdk/credential-providers';
import { DescribeOrganizationCommand, ListRootsCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { ListInstancesCommand, SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { resolveConfig } from '../config/generate.js';
import { validateOrganizationConfig, type OrganizationConfig } from '../config/schema.js';
import { listSsoDelegatedAccounts } from './sso-delegation.js';
import type { InventorySnapshot } from '../inventory/types.js';
import { DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK, MEMBER_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';

export interface OrganizationRoot { RootId: string; PolicyTypes: { Type?: string; Status?: string }[] }

/** ListRoots may return an empty page with NextToken; never guess the root/type. */
export async function readOrganizationRoot(client: Pick<OrganizationsClient, 'send'>): Promise<OrganizationRoot> {
  const roots: { Id?: string; PolicyTypes?: { Type?: string; Status?: string }[] }[] = [];
  const seen = new Set<string>(); let token: string | undefined;
  do {
    const page = await client.send(new ListRootsCommand(token ? { NextToken: token } : {}));
    roots.push(...(page.Roots ?? [])); token = page.NextToken;
    if (token && seen.has(token)) throw new Error('organization root pagination repeated a token');
    if (token) seen.add(token);
  } while (token);
  if (roots.length !== 1 || !roots[0].Id) throw new Error('expected exactly one unambiguous native organization root');
  return { RootId: roots[0].Id, PolicyTypes: roots[0].PolicyTypes ?? [] };
}

export interface PreflightClients {
  sts: { getCallerIdentity(): Promise<{ Account: string }> };
  orgs: {
    describeOrganization(): Promise<{ FeatureSet: string; ManagementAccountId: string }>;
    listRoots(): Promise<OrganizationRoot>;
    listDelegatedAdministrators(): Promise<string[]>;
  };
  sso: { listInstances(): Promise<{ InstanceArn?: string }[]> };
}

type SendableClient = { send(command: unknown): Promise<any> };
type PreflightSdkConstructor = new (config: { region: string; credentials: unknown }) => SendableClient;

/**
 * Build the read-only preflight client set. The region comes from the
 * validated config's homeRegion — never from the ambient environment, so a
 * stray AWS_REGION on the operator's shell cannot point preflight (and its
 * Identity Center reads) at the wrong regional endpoint.
 */
export function createPreflightClients(options: {
  region: string;
  profile: string;
  constructors?: { sts?: PreflightSdkConstructor; orgs?: PreflightSdkConstructor; sso?: PreflightSdkConstructor };
  credentials?: (profile: string) => unknown;
}): PreflightClients {
  const credentials = options.credentials ? options.credentials(options.profile) : fromIni({ profile: options.profile });
  const sts = new (options.constructors?.sts ?? (STSClient as unknown as PreflightSdkConstructor))({ region: options.region, credentials });
  const orgs = new (options.constructors?.orgs ?? (OrganizationsClient as unknown as PreflightSdkConstructor))({ region: options.region, credentials });
  const sso = new (options.constructors?.sso ?? (SSOAdminClient as unknown as PreflightSdkConstructor))({ region: options.region, credentials });
  return {
    sts: {
      async getCallerIdentity() {
        const out = await sts.send(new GetCallerIdentityCommand({}));
        return { Account: out?.Account ?? '' };
      },
    },
    orgs: {
      async describeOrganization() {
        const out = await orgs.send(new DescribeOrganizationCommand({}));
        return { FeatureSet: out?.Organization?.FeatureSet ?? '', ManagementAccountId: out?.Organization?.MasterAccountId ?? '' };
      },
      async listRoots() {
        return readOrganizationRoot(orgs as unknown as OrganizationsClient);
      },
      async listDelegatedAdministrators() {
        return listSsoDelegatedAccounts(orgs as unknown as OrganizationsClient);
      },
    },
    sso: {
      async listInstances() {
        const out = await sso.send(new ListInstancesCommand({}));
        return (out?.Instances ?? []).map((i: { InstanceArn?: string | null }) => ({ InstanceArn: i?.InstanceArn ?? '' }));
      },
    },
  };
}

export interface PreflightOpts {
  mode?: 'bootstrap' | 'steady';
  identityWork?: 'none' | 'manage' | 'cleanup';
  generated?: unknown;
  callerAccountId?: string;
  nodeVersion?: string;
}

export function identityWorkFromInventory(config: OrganizationConfig, inventory?: InventorySnapshot | null): 'none' | 'manage' | 'cleanup' {
  if (config.identity.enabled) return 'manage';
  if (inventory?.manifest.targets) return inventory.manifest.targets.some((t) => t.purpose === 'assignments' && t.action !== 'preserve') ? 'cleanup' : 'none';
  const names = new Set([...Object.keys(inventory?.manifest.stacks ?? {}), ...Object.keys(inventory?.stacks ?? {})]);
  return [DELEGATED_ACCESS_STACK, MGMT_OWNERSHIP_STACK, MGMT_ASSIGNMENTS_STACK, MEMBER_ASSIGNMENTS_STACK].some((name) => names.has(name)) ? 'cleanup' : 'none';
}

export interface PreflightResult {
  ok: boolean;
  info?: string[];
  warnings: string[];
  failures: string[];
  pending?: string[];
  callerAccountId?: string;
  rootId?: string;
}

/** Keep informational setup steps separate from warnings and failures in both CLIs. */
export function reportPreflightMessages(
  result: Pick<PreflightResult, 'info' | 'warnings' | 'failures'>,
  output: Pick<Console, 'log' | 'warn' | 'error'> = console,
): void {
  for (const message of result.info ?? []) output.log(`info: ${message}`);
  for (const message of result.warnings) output.warn(`warning: ${message}`);
  for (const message of result.failures) output.error(`failure: ${message}`);
}

/** Read-only dry run. Makes zero mutating SDK calls — only the reads above. */
export async function runPreflight(
  unknownInput: unknown,
  clients: PreflightClients,
  opts: PreflightOpts = {},
): Promise<PreflightResult> {
  const info: string[] = [];
  const warnings: string[] = [];
  const failures: string[] = [];
  const pending: string[] = [];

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
  const callerAccountId = caller;
  if (opts.callerAccountId && opts.callerAccountId !== caller) failures.push('expected caller does not match live STS caller');
  const recorded = resolved.generated?.managementAccountId;
  if (recorded && recorded !== '' && callerAccountId !== recorded) {
    failures.push(`sts caller ${callerAccountId} is not the recorded management account ${recorded}`);
  }

  const org = await clients.orgs.describeOrganization();
  if (!/^\d{12}$/.test(org.ManagementAccountId ?? '') || caller !== org.ManagementAccountId) {
    failures.push('STS caller is not the live organization management account, or its management identity is missing');
    return { ok: false, warnings, failures, callerAccountId };
  }
  if (org.FeatureSet !== 'ALL') {
    failures.push(`organization feature set is '${org.FeatureSet}': ALL features required (SCPs, member accounts)`);
  }

  const roots = await clients.orgs.listRoots();
  if (!roots.RootId) {
    failures.push('could not discover organization root ID');
  }
  const policies = (roots.PolicyTypes ?? []).filter((p) => p.Type === 'SERVICE_CONTROL_POLICY');
  const status = policies.length === 0 ? 'DISABLED' : policies.length === 1 ? policies[0].Status ?? 'UNKNOWN' : 'AMBIGUOUS';
  if (policies.length !== 1 || status !== 'ENABLED') {
    failures.push(`Root ${roots.RootId || '(unknown)'} SERVICE_CONTROL_POLICY is ${status}, not ENABLED: inspect/enable the SCP policy type on this root, wait until it reports ENABLED, then rerun. Preflight does not change policy types.`);
    return { ok: false, warnings, failures, callerAccountId, rootId: roots.RootId || undefined };
  }

  const identityWork = opts.identityWork ?? (input.identity.enabled ? 'manage' : 'none');
  if (identityWork !== 'none') {
    const instances = await clients.sso.listInstances();
    if (instances.length === 0) {
      const message = `Enable the Identity Center organization instance in the management console in ${input.homeRegion}, then rerun bootstrap (never auto-created)`;
      if (opts.mode === 'bootstrap') pending.push(message); else failures.push(message);
    }
    const delegated = await clients.orgs.listDelegatedAdministrators();
    const infraId = resolved.generated?.accountIds.orgInfra ?? '';
    if (delegated.some((id) => id !== infraId)) {
      failures.push(`sso.amazonaws.com delegated administration is registered to ${delegated.join(', ')} instead of org-infra: deregister it first so bootstrap can register org-infra`);
    } else if (delegated.includes(infraId)) {
      // Only this installation's infra account is registered.
    } else if (opts.mode === 'bootstrap') {
      info.push(infraId
        ? `Bootstrap will register org-infra (${infraId}) as the Identity Center delegated administrator.`
        : 'Bootstrap will configure Identity Center delegated administration after setting up the org-infra account.');
    } else {
      failures.push(`org-infra (${infraId}) is not registered for sso.amazonaws.com delegated administration: run bootstrap to register it via RegisterDelegatedAdministrator`);
    }
  }

  for (const project of input.projects) {
    for (const env of [project.environments.beta, project.environments.prod, ...(project.environments.sandbox ?? [])]) {
      if (env && !env.email.endsWith(`@${input.accountEmail.domain}`)) {
        warnings.push(`project ${project.key}: ${env.accountName} email domain differs from accountEmail.domain`);
      }
    }
  }

  return { ok: failures.length === 0 && pending.length === 0, ...(info.length ? { info } : {}), warnings, failures, ...(pending.length ? { pending } : {}), callerAccountId, rootId: roots.RootId || undefined };
}
