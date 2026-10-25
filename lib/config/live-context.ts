import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { GeneratedConfig, parseGeneratedConfig } from './generate.js';
import type { OrganizationConfig } from './schema.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import { MGMT_OWNERSHIP_STACK, permissionSetArnsFromOutputs } from '../access/permission-set-outputs.js';
import { MANAGEMENT_PERMISSION_SET } from '../access/resolve-access.js';
import { parseInventoryManifest, ROOT_INVENTORY_STACK, type ActiveAccount, type InventorySnapshot } from '../inventory/types.js';

export interface LiveContext {
  version: 1;
  inventory: InventorySnapshot;
  active: ActiveAccount[];
  generated: GeneratedConfig;
}

function projectGenerated(inventory: InventorySnapshot, active: ActiveAccount[], identityCenter: GeneratedConfig['identityCenter']): GeneratedConfig {
  const installation = inventory.manifest.installation;
  const root = inventory.stacks[ROOT_INVENTORY_STACK];
  if (!root) throw new Error('live context is missing native root ownership');
  const required = (key: string) => {
    const value = root.outputs[key];
    if (!value) throw new Error(`native root is missing ${key}`);
    return value;
  };
  const projects: Record<string, Record<string, string>> = {};
  for (const account of active) if (account.projectKey && account.envKey) {
    (projects[account.projectKey] ??= {})[account.envKey] = account.accountId;
  }
  const id = (key: string) => active.find((a) => a.key === key)?.accountId;
  const owner = inventory.stacks[MGMT_OWNERSHIP_STACK];
  if (owner) identityCenter = { ...identityCenter,
    permissionSetArns: permissionSetArnsFromOutputs([MANAGEMENT_PERMISSION_SET], owner.outputs) };
  return parseGeneratedConfig({
    managementAccountId: installation.managementAccountId, organizationId: installation.organizationId,
    homeRegion: installation.homeRegion, rootId: required('RootId'),
    ouIds: { infrastructure: required('InfrastructureOuId'), applications: required('ApplicationsOuId') },
    accountIds: { orgInfra: id('foundation/org-infra') ?? '', source: id('foundation/source') ?? '',
      ...(id('foundation/dns') ? { dns: id('foundation/dns') } : {}),
      ...(id('foundation/images') ? { images: id('foundation/images') } : {}), projects },
    identityCenter,
    inventory: { ...inventory.manifest, accounts: inventory.accounts },
  });
}

export function generatedFromInventory(input: {
  config: OrganizationConfig; inventory: InventorySnapshot; identityCenter: GeneratedConfig['identityCenter'];
}): GeneratedConfig {
  return projectGenerated(input.inventory, selectActiveAccounts(input.config, input.inventory), input.identityCenter);
}

const schema = z.object({
  version: z.literal(1),
  inventory: z.object({
    manifest: z.unknown().transform(parseInventoryManifest), accounts: z.record(z.string(), z.unknown()),
    stacks: z.record(z.string(), z.object({
      stackName: z.string(), stackId: z.string(), status: z.string(), template: z.object({ Resources: z.record(z.string(), z.unknown()) }).passthrough(),
      outputs: z.record(z.string(), z.string()), physicalIds: z.record(z.string(), z.string()), tags: z.record(z.string(), z.string()),
    }).strict()), accountStates: z.record(z.string(), z.string()).optional(),
  }).strict(),
  active: z.array(z.object({ key: z.string(), accountId: z.string().regex(/^\d{12}$/),
    regions: z.array(z.string()).min(1), projectKey: z.string().optional(), envKey: z.string().optional() }).strict()),
  generated: GeneratedConfig,
}).strict();

/** Validate a disposable synth artifact against its included native ownership proof. */
export function parseLiveContext(input: unknown): LiveContext {
  const parsed = schema.parse(input);
  const manifest = parseInventoryManifest({ ...parsed.inventory.manifest, accounts: parsed.inventory.accounts });
  const inventory = { ...parsed.inventory, accounts: manifest.accounts } as InventorySnapshot;
  for (const identity of Object.values(inventory.accounts)) {
    if (!identity.accountId) continue;
    const native = inventory.stacks[identity.stackName];
    const resource = native?.template.Resources[identity.logicalId];
    if (!native || native.tags['org-forge:installation'] !== manifest.installation.installationId ||
        native.physicalIds[identity.logicalId] !== identity.accountId || native.outputs[identity.outputKey] !== identity.accountId ||
        resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.Email !== identity.email ||
        resource.Properties?.AccountName !== identity.accountName) throw new Error(`live context identity proof disagrees: ${identity.key}`);
  }
  const seen = new Set<string>();
  for (const account of parsed.active) {
    const identity = inventory.accounts[account.key];
    if (!identity || identity.accountId !== account.accountId || identity.projectKey !== account.projectKey ||
        identity.envKey !== account.envKey || seen.has(account.key) || inventory.accountStates?.[account.accountId] !== 'ACTIVE') {
      throw new Error(`invalid active live-context account: ${account.key}`);
    }
    seen.add(account.key);
  }
  const expected = projectGenerated(inventory, parsed.active, parsed.generated.identityCenter);
  if (!isDeepStrictEqual(expected, parsed.generated)) throw new Error('generated projection disagrees with live context');
  return { version: 1, inventory, active: parsed.active, generated: expected };
}

export function readLiveContext(env: NodeJS.ProcessEnv = process.env): LiveContext | undefined {
  const path = env.ORG_FORGE_LIVE_CONTEXT;
  return path ? parseLiveContext(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
}
