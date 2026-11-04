import { createHash } from 'node:crypto';
import type { OrganizationConfig } from '../config/schema.js';
import { generatedFromInventory, parseLiveContext, type LiveContext } from '../config/live-context.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import { projectDeliveryContractSchema, type ProjectDeliveryContract } from './types.js';
import { deliveryNames } from './names.js';

export function canonicalContractJson(value: unknown): string {
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}
export const deliveryContractDigest = (contract: ProjectDeliveryContract): string => createHash('sha256').update(canonicalContractJson(contract)).digest('hex');

/** Validate names and every cross-field coordinate as well as the wire shape. */
export function parseDeliveryContract(input: unknown): ProjectDeliveryContract {
  const c = projectDeliveryContractSchema.parse(input);
  const n = deliveryNames(c.installationId, c.projectKey);
  const source = c.source;
  if (c.installationId.split(':')[1] === source.accountId || source.foundationStackName !== n.foundationStackName ||
      !source.regions.includes(source.homeRegion) ||
      c.repository.arn !== `arn:aws:codecommit:${source.homeRegion}:${source.accountId}:${c.repository.name}` ||
      c.repository.cloneUrl !== `https://git-codecommit.${source.homeRegion}.amazonaws.com/v1/repos/${c.repository.name}`) throw new Error('delivery contract source/identity coordinates disagree');
  const seen = new Set([source.accountId, c.installationId.split(':')[1]]);
  for (const [env, member] of Object.entries(c.members)) {
    if (seen.has(member.accountId)) throw new Error('delivery member account collision'); seen.add(member.accountId);
    const bridge = ['beta', 'prod'].includes(env) ? `arn:aws:iam::${member.accountId}:role/${n.authorBridgeRoleName}` : undefined;
    if (member.authorBridgeRoleArn !== bridge || member.regions.some((r) => !source.regions.includes(r))) throw new Error('delivery member bridge/region mismatch');
  }
  return c;
}

export function buildDeliveryContract(input: { config: OrganizationConfig; context: LiveContext; projectKey: string; state: ProjectDeliveryContract['state'] }): ProjectDeliveryContract {
  const { config, projectKey, state } = input;
  const project = config.projects.find((p) => p.key === projectKey);
  if (!project || project.repository === false) throw new Error('delivery contract requires a declared project repository');
  if (!project.delivery.enabled && state !== 'inactive') throw new Error('disabled delivery cannot become active');
  const inventory = input.context.inventory;
  const active = selectActiveAccounts(config, inventory);
  // Source/generated hints cannot supply authority; reconstruct and verify the
  // disposable projection against native account resources/outputs/physical IDs.
  parseLiveContext({ ...input.context, active, generated: generatedFromInventory({ config, inventory, identityCenter: input.context.generated.identityCenter }) });
  const source = active.find((a) => a.key === 'foundation/source');
  if (!source) throw new Error('active native source account is required');
  const accounts = active.filter((a) => a.projectKey === projectKey);
  const installationId = inventory.manifest.installation.installationId;
  const n = deliveryNames(installationId, projectKey);
  const homeRegion = inventory.manifest.installation.homeRegion;
  const sorted = (rs: string[]) => [...new Set(rs)].sort();
  const regions = sorted([homeRegion, ...accounts.flatMap((a) => a.regions)]);
  return parseDeliveryContract({ version: 1, installationId, projectKey, state,
    source: { accountId: source.accountId, homeRegion, regions, foundationStackName: n.foundationStackName },
    repository: { name: project.repository, arn: `arn:aws:codecommit:${homeRegion}:${source.accountId}:${project.repository}`,
      cloneUrl: `https://git-codecommit.${homeRegion}.amazonaws.com/v1/repos/${project.repository}`, branch: project.delivery.branch },
    members: Object.fromEntries(accounts.sort((a, b) => a.envKey!.localeCompare(b.envKey!)).map((a) => [a.envKey!, {
      accountId: a.accountId, regions: sorted(a.regions),
      ...(['beta', 'prod'].includes(a.envKey!) ? { authorBridgeRoleArn: `arn:aws:iam::${a.accountId}:role/${n.authorBridgeRoleName}` } : {}),
    }])) });
}

export function assertUniqueDeliveryNames(contracts: ProjectDeliveryContract[]): void {
  const seen = new Set<string>();
  for (const c of contracts) {
    const n = deliveryNames(c.installationId, c.projectKey);
    const identities = [`stack:${c.source.accountId}:${c.source.foundationStackName}`, `author:${c.source.accountId}:${n.authorRoleName}`];
    for (const id of identities) { if (seen.has(id)) throw new Error(`delivery name collision: ${id}`); seen.add(id); }
  }
}
