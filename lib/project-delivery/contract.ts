import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { OrganizationConfig } from '../config/schema.js';
import { generatedFromInventory, parseLiveContext, type LiveContext } from '../config/live-context.js';
import { selectActiveAccounts } from '../inventory/reconcile.js';
import type { OwnedStackSnapshot } from '../inventory/types.js';
import { projectDeliveryContractSchema, type ProjectDeliveryContract, type DeliveryContractTarget } from './types.js';
import { deliveryNames, deliveryToolkit } from './names.js';

export function canonicalContractJson(value: unknown): string {
  const sort = (v: any): any => Array.isArray(v) ? v.map(sort) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, sort(v[k])])) : v;
  return JSON.stringify(sort(value));
}
export const deliveryContractDigest = (contract: ProjectDeliveryContract): string => createHash('sha256').update(canonicalContractJson(contract)).digest('hex');
/** Coordinate epoch for toolkit authorization; ready publication is not a new
 * authorization graph. The author-role output anchor still uses the full digest. */
export const deliveryAuthorizationDigest = (contract: ProjectDeliveryContract): string => deliveryContractDigest({ ...contract, state: 'pending' });

/** Validate names and every cross-field coordinate as well as the wire shape. */
export function parseDeliveryContract(input: unknown): ProjectDeliveryContract {
  const c = projectDeliveryContractSchema.parse(input);
  const n = deliveryNames(c.installationId, c.projectKey);
  const source = c.source;
  if (c.installationId.split(':')[1] === source.accountId || source.foundationStackName !== n.foundationStackName ||
      !source.regions.includes(source.homeRegion) || c.boundaryArn !== `arn:aws:iam::${source.accountId}:policy/${n.boundaryName}` ||
      !isDeepStrictEqual(c.pipeline, { stackName: n.pipelineStackName, stackPrefix: n.stackPrefix, name: n.pipelineName }) ||
      c.repository.arn !== `arn:aws:codecommit:${source.homeRegion}:${source.accountId}:${c.repository.name}` ||
      c.repository.cloneUrl !== `https://git-codecommit.${source.homeRegion}.amazonaws.com/v1/repos/${c.repository.name}`) throw new Error('delivery contract source/identity coordinates disagree');
  const checkToolkits = (accountId: string, regions: string[], toolkits: ProjectDeliveryContract['bootstrap']) => {
    if (!isDeepStrictEqual(Object.keys(toolkits).sort(), regions) || regions.some((r) => !isDeepStrictEqual(toolkits[r], deliveryToolkit(c.installationId, c.projectKey, accountId, r)))) throw new Error('delivery toolkit identity/region mismatch');
  };
  checkToolkits(source.accountId, source.regions, c.bootstrap);
  const seen = new Set([source.accountId, c.installationId.split(':')[1]]);
  for (const [env, member] of Object.entries(c.members)) {
    if (seen.has(member.accountId)) throw new Error('delivery member account collision'); seen.add(member.accountId);
    const bridge = ['beta', 'prod'].includes(env) ? `arn:aws:iam::${member.accountId}:role/${n.authorBridgeRoleName}` : undefined;
    if (member.authorBridgeRoleArn !== bridge || member.regions.some((r) => !source.regions.includes(r))) throw new Error('delivery member bridge/region mismatch');
    checkToolkits(member.accountId, member.regions, member.bootstrap);
  }
  if (c.state === 'ready' && !Object.keys(c.members).length) throw new Error('ready delivery contract needs active native members');
  return c;
}

export function buildDeliveryContract(input: { config: OrganizationConfig; context: LiveContext; projectKey: string; state: ProjectDeliveryContract['state'] }): ProjectDeliveryContract {
  const { config, projectKey, state } = input;
  const project = config.projects.find((p) => p.key === projectKey);
  if (!project || project.repository === false) throw new Error('delivery contract requires a declared project repository');
  if (!project.delivery.enabled && state !== 'inactive') throw new Error('disabled delivery cannot become pending/ready');
  const inventory = input.context.inventory;
  const active = selectActiveAccounts(config, inventory);
  // Source/generated hints cannot supply authority; reconstruct and verify the
  // disposable projection against native account resources/outputs/physical IDs.
  parseLiveContext({ ...input.context, active, generated: generatedFromInventory({ config, inventory, identityCenter: input.context.generated.identityCenter }) });
  const source = active.find((a) => a.key === 'foundation/source');
  if (!source) throw new Error('active native source account is required');
  const accounts = active.filter((a) => a.projectKey === projectKey);
  const declared = [project.environments.beta, project.environments.prod, ...(project.environments.sandbox ?? [])].filter((e) => e?.enabled).length;
  if (state === 'ready' && (!declared || accounts.length !== declared)) throw new Error('ready delivery requires every enabled native account to be active/discovered');
  const installationId = inventory.manifest.installation.installationId;
  const n = deliveryNames(installationId, projectKey);
  const homeRegion = inventory.manifest.installation.homeRegion;
  const sorted = (rs: string[]) => [...new Set(rs)].sort();
  const regions = sorted([homeRegion, ...accounts.flatMap((a) => a.regions)]);
  const toolkits = (accountId: string, rs: string[]) => Object.fromEntries(rs.map((r) => [r, deliveryToolkit(installationId, projectKey, accountId, r)]));
  return parseDeliveryContract({ version: 1, installationId, projectKey, state,
    source: { accountId: source.accountId, homeRegion, regions, foundationStackName: n.foundationStackName },
    repository: { name: project.repository, arn: `arn:aws:codecommit:${homeRegion}:${source.accountId}:${project.repository}`,
      cloneUrl: `https://git-codecommit.${homeRegion}.amazonaws.com/v1/repos/${project.repository}`, branch: project.delivery.branch },
    pipeline: { stackName: n.pipelineStackName, stackPrefix: n.stackPrefix, name: n.pipelineName },
    boundaryArn: `arn:aws:iam::${source.accountId}:policy/${n.boundaryName}`, bootstrap: toolkits(source.accountId, regions),
    members: Object.fromEntries(accounts.sort((a, b) => a.envKey!.localeCompare(b.envKey!)).map((a) => [a.envKey!, {
      accountId: a.accountId, regions: sorted(a.regions), bootstrap: toolkits(a.accountId, sorted(a.regions)),
      ...(['beta', 'prod'].includes(a.envKey!) ? { authorBridgeRoleArn: `arn:aws:iam::${a.accountId}:role/${n.authorBridgeRoleName}` } : {}),
    }])) });
}

export function assertUniqueDeliveryNames(contracts: ProjectDeliveryContract[]): void {
  const seen = new Set<string>();
  for (const c of contracts) {
    const n = deliveryNames(c.installationId, c.projectKey);
    // Qualifiers are installation-wide, not merely region-local.
    const identities = [`qualifier:${c.bootstrap[c.source.homeRegion]?.qualifier}`, `stack:${c.source.accountId}:${c.source.foundationStackName}`,
      `pipeline:${c.source.accountId}:${c.pipeline.stackPrefix}`, `boundary:${c.boundaryArn}`, `author:${c.source.accountId}:${n.authorRoleName}`,
      ...Object.entries(c.bootstrap).map(([region, t]) => `bucket:${t.bucketName}`)];
    for (const id of identities) { if (seen.has(id)) throw new Error(`delivery name collision: ${id}`); seen.add(id); }
  }
}

/** Only platform native outputs plus a real, revision-tagged physical IAM role. */
export async function readDeliveryContract(input: { target: DeliveryContractTarget; readStack(target: DeliveryContractTarget): Promise<OwnedStackSnapshot | null> }): Promise<ProjectDeliveryContract> {
  const { target } = input;
  const native = await input.readStack(target);
  if (!native || native.stackName !== target.stackName ||
      !native.stackId.startsWith(`arn:aws:cloudformation:${target.region}:${target.accountId}:stack/${target.stackName}/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(native.status) ||
      native.tags['org-forge:installation'] !== target.installationId || native.tags['org-forge:project'] !== target.projectKey) throw new Error('native delivery foundation missing or ownership/status mismatch');
  const c = parseDeliveryContract(JSON.parse(native.outputs.OrgForgeDeliveryContract));
  if (c.installationId !== target.installationId || c.projectKey !== target.projectKey || c.source.accountId !== target.accountId ||
      c.source.homeRegion !== target.region || c.source.foundationStackName !== target.stackName) throw new Error('native delivery output coordinates disagree');
  const digest = deliveryContractDigest(c); const n = deliveryNames(c.installationId, c.projectKey);
  const roles = Object.entries(native.template.Resources).filter(([, r]) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === n.authorRoleName);
  if (native.outputs.OrgForgeDeliveryContractDigest !== digest || roles.length !== 1 ||
      native.physicalIds[roles[0][0]] !== n.authorRoleName ||
      !(roles[0][1].Properties?.Tags as { Key: string; Value: string }[] ?? []).some((t) => t.Key === 'org-forge:contract-revision' && t.Value === digest)) throw new Error('native contract digest/physical author revision anchor mismatch');
  return c;
}
