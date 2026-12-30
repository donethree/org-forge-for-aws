import { DescribeStacksCommand, type DescribeStacksCommandOutput } from '@aws-sdk/client-cloudformation';
import { RegionInfo } from 'aws-cdk-lib/region-info';
import { z } from 'zod';
import { cloudFormationStackPartition } from '../cloudtrail/ownership.js';
import { PORTAL_MANAGEMENT_READ_STACK } from './management-read-roles.js';
import { portalReleaseCoordinatesSchema } from './release.js';

const EDGE_REGION = 'us-east-1';
/** Stack-level tag for the future approved native deployment boundary, not a template property. */
export const PORTAL_STACK_INSTALLATION_TAG = 'org-forge:installation';

export const PORTAL_STACK_TARGETS = Object.freeze({
  regional: Object.freeze({ stackName: 'OrgForgePortal', route: 'orgInfraHome' }),
  edge: Object.freeze({ stackName: 'OrgForgePortalEdge', route: 'orgInfraEdge' }),
  zone: Object.freeze({ stackName: 'OrgForgePortalZone', route: 'orgInfraHome' }),
  certificate: Object.freeze({ stackName: 'OrgForgePortalCertificate', route: 'orgInfraEdge' }),
  managementReaders: Object.freeze({ stackName: PORTAL_MANAGEMENT_READ_STACK, route: 'managementHome' }),
});
const targets = PORTAL_STACK_TARGETS;
type Target = keyof typeof targets;
const targetKeys = Object.keys(targets) as Target[];

const coordinates = portalReleaseCoordinatesSchema.extend({ managementAccountId: z.string().regex(/^\d{12}$/) });
export type PortalStackCoordinates = Readonly<z.infer<typeof coordinates>>;

type Client = { send(command: DescribeStacksCommand): Promise<DescribeStacksCommandOutput> };
type ScopedClient = Readonly<{ accountId: string; region: string; client: Client }>;
/** The adapter must independently pin the effective client account and endpoint Region. These labels alone cannot prove them. */
export type PortalStackClients = Readonly<Record<(typeof targets)[Target]['route'], ScopedClient>>;

const pin = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('unrecorded') }),
  z.strictObject({ state: z.literal('pending'), stackId: z.string().optional() }),
  z.strictObject({ state: z.literal('owned'), stackId: z.string() }),
]);
const pinSnapshot = coordinates.extend({ version: z.literal(1), stacks: z.strictObject({
  regional: pin, edge: pin, zone: pin, certificate: pin, managementReaders: pin,
}) });
export type PortalStackPinSnapshot = PortalStackCoordinates & Readonly<{
  version: 1;
  stacks: Readonly<Record<Target, Readonly<z.infer<typeof pin>>>>;
}>;

/** Privileged, independent read/verification seam. Verify the current durable checkpoint before returning it.
 * Unrecorded means the verified checkpoint has no pin or pending intent for that slot, not that lookup failed.
 * Never fill this snapshot from DescribeStacks, a release artifact, config, or caller-asserted receipts.
 */
export type ReadVerifiedPortalStackPins = (expected: PortalStackCoordinates) => Promise<PortalStackPinSnapshot>;

type StackTarget = Readonly<{ stackName: string; accountId: string; region: string }>;
type StackEvidence = StackTarget & Readonly<
  { state: 'absent' } | { state: 'owned'; stackId: string; status: 'CREATE_COMPLETE' | 'UPDATE_COMPLETE' }
>;
export type PortalStackOwnership = PortalStackCoordinates & Readonly<{ stacks: Readonly<Record<Target, StackEvidence>> }>;

type Denial = 'installation-coordinates' | 'client-scope' | 'receipt-unavailable' | 'receipt-invalid' | 'pending-receipt' |
  'stack-unreadable' | 'stack-identity' | 'missing-owned-stack' | 'unsettled-stack' | 'installation-tag' | 'unrecorded-stack';

export class PortalStackOwnershipError extends Error {
  constructor(readonly reason: Denial, readonly target?: Target) {
    super(`portal stack ownership${target ? ` ${target}` : ''}: ${reason}`);
    this.name = 'PortalStackOwnershipError';
  }
}

function scopedSender(scope: ScopedClient | undefined, accountId: string, region: string): Client {
  if (scope?.accountId !== accountId || scope.region !== region || typeof scope.client?.send !== 'function') {
    throw new PortalStackOwnershipError('client-scope');
  }
  return scope.client;
}

function exactArn(stackId: unknown, target: StackTarget): stackId is string {
  return typeof stackId === 'string' && cloudFormationStackPartition(stackId, target) === 'aws';
}

async function describeExact(client: Client, target: Target, name: string) {
  let reply: DescribeStacksCommandOutput;
  try {
    reply = await client.send(new DescribeStacksCommand({ StackName: name }));
  } catch (error) {
    // DescribeStacks has no typed not-found exception. Only the exact known ValidationError for this name counts.
    if (error instanceof Error && error.name === 'ValidationError' && error.message === `Stack with id ${name} does not exist`) {
      return null;
    }
    throw new PortalStackOwnershipError('stack-unreadable', target);
  }
  if (!Array.isArray(reply?.Stacks) || reply.Stacks.length !== 1 || !reply.Stacks[0] || reply.NextToken !== undefined) {
    throw new PortalStackOwnershipError('stack-unreadable', target);
  }
  return reply.Stacks[0];
}

/** Per-stack evidence for the five fixed native targets. No partial result on denial, no phase or write authority. */
export async function readPortalStackOwnership(
  expected: PortalStackCoordinates,
  clients: PortalStackClients,
  readVerifiedStackPins: ReadVerifiedPortalStackPins,
): Promise<PortalStackOwnership> {
  const checked = coordinates.safeParse(expected);
  if (!checked.success) throw new PortalStackOwnershipError('installation-coordinates');
  const trusted = Object.freeze(checked.data);
  const { installationId, managementAccountId, orgInfraAccountId, homeRegion } = trusted;
  if (installationId.split(':')[1] !== managementAccountId || orgInfraAccountId === managementAccountId ||
      RegionInfo.get(homeRegion).partition !== 'aws') {
    throw new PortalStackOwnershipError('installation-coordinates');
  }

  const routes = {
    orgInfraHome: { accountId: orgInfraAccountId, region: homeRegion, client: scopedSender(clients?.orgInfraHome, orgInfraAccountId, homeRegion) },
    orgInfraEdge: { accountId: orgInfraAccountId, region: EDGE_REGION, client: scopedSender(clients?.orgInfraEdge, orgInfraAccountId, EDGE_REGION) },
    managementHome: { accountId: managementAccountId, region: homeRegion, client: scopedSender(clients?.managementHome, managementAccountId, homeRegion) },
  };
  if (routes.managementHome.client === routes.orgInfraHome.client || routes.managementHome.client === routes.orgInfraEdge.client ||
      (homeRegion !== EDGE_REGION && routes.orgInfraHome.client === routes.orgInfraEdge.client)) {
    throw new PortalStackOwnershipError('client-scope');
  }

  let checkpoint: unknown;
  try { checkpoint = await readVerifiedStackPins(trusted); }
  catch { throw new PortalStackOwnershipError('receipt-unavailable'); }
  const verified = pinSnapshot.safeParse(checkpoint);
  if (!verified.success || verified.data.installationId !== installationId || verified.data.managementAccountId !== managementAccountId ||
      verified.data.orgInfraAccountId !== orgInfraAccountId || verified.data.homeRegion !== homeRegion) {
    throw new PortalStackOwnershipError('receipt-invalid');
  }
  const stacks = {} as Record<Target, StackEvidence>;
  for (const target of targetKeys) {
    const { stackName, route } = targets[target];
    const { accountId, region } = routes[route];
    const record = verified.data.stacks[target];
    const stackTarget = { stackName, accountId, region };
    if (record.state !== 'unrecorded' && record.stackId !== undefined && !exactArn(record.stackId, stackTarget)) {
      throw new PortalStackOwnershipError('receipt-invalid', target);
    }
    if (record.state === 'pending') throw new PortalStackOwnershipError('pending-receipt', target);
  }

  for (const target of targetKeys) {
    const { stackName, route } = targets[target];
    const { accountId, region, client } = routes[route];
    const record = verified.data.stacks[target];
    const stackTarget = { stackName, accountId, region };
    const stack = await describeExact(client, target, stackName);
    if (!stack) {
      if (record.state !== 'unrecorded') throw new PortalStackOwnershipError('missing-owned-stack', target);
      stacks[target] = Object.freeze({ ...stackTarget, state: 'absent' });
      continue;
    }

    const { StackName, StackId, StackStatus, Tags } = stack;
    if (StackName !== stackName || !exactArn(StackId, stackTarget) || (record.state === 'owned' && StackId !== record.stackId)) {
      throw new PortalStackOwnershipError('stack-identity', target);
    }
    if (StackStatus !== 'CREATE_COMPLETE' && StackStatus !== 'UPDATE_COMPLETE') {
      throw new PortalStackOwnershipError('unsettled-stack', target);
    }
    const installationTags = Array.isArray(Tags) ? Tags.filter((tag) => tag?.Key === PORTAL_STACK_INSTALLATION_TAG) : [];
    if (installationTags.length !== 1 || installationTags[0].Value !== installationId) {
      throw new PortalStackOwnershipError('installation-tag', target);
    }
    if (record.state !== 'owned') throw new PortalStackOwnershipError('unrecorded-stack', target);
    stacks[target] = Object.freeze({ ...stackTarget, state: 'owned', stackId: StackId, status: StackStatus });
  }
  return Object.freeze({ ...trusted, stacks: Object.freeze(stacks) });
}
