import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DescribeStackEventsCommand, DescribeStackResourceCommand, DescribeStacksCommand, type CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { DescribeOrganizationalUnitCommand, ListTagsForResourceCommand, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { readStackEvidence } from '../inventory/cfn-adapter.js';
import { genesisCreateToken, initialManifest, inventoryApplicationsOu, inventoryRevision } from '../inventory/manifest.js';
import { verifyInventoryAccount, verifyInventoryRoot } from '../inventory/read-inventory.js';
import { installationIdentity, isNativeRootStackArn, parseInventoryManifest, ROOT_INVENTORY_STACK, type InstallationIdentity } from '../inventory/types.js';

type ManagementEndpoint = Readonly<{ cfn: Pick<CloudFormationClient, 'send'>; organizations: Pick<OrganizationsClient, 'send'> }>;
type Scope = Readonly<{ installation: InstallationIdentity; rootStackId: string }>;
type Anchor = Readonly<{ version: 1; installationId: string; rootStackId: string; evidenceId: string }>;

const revisionKey = 'org-forge:inventory-revision';
const maxEventPages = 64;
const maxTagPages = 16;
const maxEvents = 10_000;

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error();
}

function time(date: Date | undefined): number {
  const milliseconds = date instanceof Date && date.getTime();
  requireEvidence(typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds > 0);
  return milliseconds;
}

function continuation(token: string | undefined, seen: Set<string>): string | undefined {
  if (token === undefined) return;
  requireEvidence(typeof token === 'string' && token.length > 0 && !seen.has(token));
  seen.add(token);
  return token;
}

function hasRevision(tags: unknown, revision: string): boolean {
  if (!Array.isArray(tags) || tags.some(t => !t || typeof t.Key !== 'string' || typeof t.Value !== 'string')) return false;
  const matches = tags.filter(t => t.Key === revisionKey);
  return matches.length === 1 && matches[0].Value === revision;
}

async function describeRoot(cfn: ManagementEndpoint['cfn'], rootStackId: string, installationId: string) {
  const response = await cfn.send(new DescribeStacksCommand({ StackName: rootStackId }));
  requireEvidence(response.$metadata?.httpStatusCode === 200 && Array.isArray(response.Stacks) && response.Stacks.length === 1);
  const stack = response.Stacks[0];
  requireEvidence(stack?.StackId === rootStackId && stack.StackName === ROOT_INVENTORY_STACK && stack.EnableTerminationProtection === true &&
    (stack.StackStatus === 'CREATE_COMPLETE' || stack.StackStatus === 'UPDATE_COMPLETE') &&
    stack.ParentId === undefined && stack.RootId === undefined && stack.DeletionTime === undefined);
  const owner = stack.Tags?.filter(tag => tag.Key === 'org-forge:installation');
  requireEvidence(owner?.length === 1 && owner[0].Value === installationId && Array.isArray(stack.Outputs) &&
    stack.Outputs.every(o => typeof o?.OutputKey === 'string' && typeof o?.OutputValue === 'string') &&
    new Set(stack.Outputs.map(o => o.OutputKey)).size === stack.Outputs.length);
  return stack;
}

async function requireNativeOuResource(cfn: ManagementEndpoint['cfn'], rootStackId: string, logicalId: string, ouId: string) {
  const result = await cfn.send(new DescribeStackResourceCommand({ StackName: rootStackId, LogicalResourceId: logicalId }));
  const resource = result.StackResourceDetail;
  requireEvidence(result.$metadata?.httpStatusCode === 200 && resource?.StackId === rootStackId && resource.StackName === ROOT_INVENTORY_STACK &&
    resource.LogicalResourceId === logicalId && resource.PhysicalResourceId === ouId && resource.ResourceType === 'AWS::Organizations::OrganizationalUnit' &&
    (resource.ResourceStatus === 'CREATE_COMPLETE' || resource.ResourceStatus === 'UPDATE_COMPLETE'));
}

async function requireLiveOu(organizations: ManagementEndpoint['organizations'], installation: InstallationIdentity, ouId: string, revision: string) {
  const response = await organizations.send(new DescribeOrganizationalUnitCommand({ OrganizationalUnitId: ouId }));
  const ou = response.OrganizationalUnit;
  requireEvidence(response.$metadata?.httpStatusCode === 200 && ou?.Id === ouId && ou.Name === 'Applications' &&
    ou.Arn === `arn:aws:organizations::${installation.managementAccountId}:ou/${installation.organizationId}/${ouId}`);
  const seen = new Set<string>();
  const tags: unknown[] = [];
  for (let page = 0, next: string | undefined; page < maxTagPages; page++) {
    const result = await organizations.send(new ListTagsForResourceCommand({ ResourceId: ouId, ...(next ? { NextToken: next } : {}) }));
    requireEvidence(result.$metadata?.httpStatusCode === 200 && Array.isArray(result.Tags) && tags.length + result.Tags.length <= 50);
    tags.push(...result.Tags);
    next = continuation(result.NextToken, seen);
    if (!next) { requireEvidence(hasRevision(tags, revision)); return; }
  }
  throw new Error();
}

async function requireCreateHistory(cfn: ManagementEndpoint['cfn'], evidence: {
  rootStackId: string; rootId: string; logicalId: string; ouId: string; revision: string; token: string; created: number; updated?: number;
}) {
  const { rootStackId, rootId, logicalId, ouId, revision, token, created, updated } = evidence;
  const seen = new Set<string>();
  const tokens = new Set<string>();
  let start: number | undefined, end: number | undefined, ouProperties: number | undefined, ouComplete: number | undefined;
  for (let page = 0, next: string | undefined; page < maxEventPages; page++) {
    const response = await cfn.send(new DescribeStackEventsCommand({ StackName: rootStackId, ...(next ? { NextToken: next } : {}) }));
    requireEvidence(response.$metadata?.httpStatusCode === 200 && Array.isArray(response.StackEvents) &&
      response.StackEvents.length > 0 && seen.size + response.StackEvents.length <= maxEvents);
    for (const event of response.StackEvents) {
      requireEvidence(event?.StackId === rootStackId && event.StackName === ROOT_INVENTORY_STACK &&
        typeof event.EventId === 'string' && event.EventId.length > 0 && !seen.has(event.EventId));
      seen.add(event.EventId);
      if (event.ResourceStatus !== 'CREATE_IN_PROGRESS' && event.ResourceStatus !== 'CREATE_COMPLETE') continue;
      if (event.LogicalResourceId === ROOT_INVENTORY_STACK || event.PhysicalResourceId === rootStackId) {
        requireEvidence(event.ResourceType === 'AWS::CloudFormation::Stack' && event.LogicalResourceId === ROOT_INVENTORY_STACK &&
          event.PhysicalResourceId === rootStackId && event.ClientRequestToken === token);
        if (event.ResourceStatus === 'CREATE_IN_PROGRESS') { requireEvidence(start === undefined); start = time(event.Timestamp); }
        else { requireEvidence(end === undefined); end = time(event.Timestamp); }
      } else if (event.LogicalResourceId === logicalId) {
        requireEvidence(event.ResourceType === 'AWS::Organizations::OrganizationalUnit' && event.ClientRequestToken === token &&
          (event.PhysicalResourceId === undefined || event.PhysicalResourceId === '' || event.PhysicalResourceId === ouId));
        if (event.ResourceStatus === 'CREATE_COMPLETE') {
          requireEvidence(ouComplete === undefined && event.PhysicalResourceId === ouId);
          ouComplete = time(event.Timestamp);
        } else if (event.ResourceProperties !== undefined) {
          // The native resource event, not GetTemplate's current Original body,
          // proves the historical revision was actually applied in CREATE.
          const properties = JSON.parse(event.ResourceProperties);
          requireEvidence(properties?.Name === 'Applications' && properties.ParentId === rootId && hasRevision(properties.Tags, revision));
          ouProperties = Math.min(ouProperties ?? Infinity, time(event.Timestamp));
        }
      }
    }
    next = continuation(response.NextToken, tokens);
    if (!next) {
      requireEvidence(start !== undefined && end !== undefined && ouProperties !== undefined && ouComplete !== undefined &&
        created <= start && start <= ouProperties && ouProperties <= ouComplete && ouComplete <= end && (updated === undefined || end <= updated));
      return;
    }
  }
  throw new Error();
}

/** Read-only evidence, never a first-install decision or CREATE permit. Trusted management
 * code must independently pin the root ARN and installation, and bind both SDK senders to
 * the AWS management principal/endpoints (CloudFormation in the installation's home Region).
 * No source config, discovery, or fallback credentials. The management CREATE issuer is a
 * trust boundary. The caller must separately establish current pipeline/bucket ownership,
 * no prior portal/checkpoint (including rolled back state), and durable one-time consumption. */
export async function readPortalGenesisAnchor(scope: Scope, management: ManagementEndpoint): Promise<Anchor> {
  try {
    const { rootStackId, installation: { installationId, ...coordinates } } = scope;
    const installation = installationIdentity(coordinates);
    requireEvidence(installation.installationId === installationId && SUPPORTED_REGIONS.has(installation.homeRegion) && isNativeRootStackArn(rootStackId, installation));
    const { cfn, organizations } = management;
    const before = await describeRoot(cfn, rootStackId, installationId);
    const root = await readStackEvidence(cfn, rootStackId, before);
    const manifest = verifyInventoryRoot(root, installation);
    const marker = manifest.portalBaseline;
    requireEvidence(marker && root.outputs.RootId === marker.rootId);
    // Reconstruct only the expected CREATE payload, never an issuance fact.
    const original = parseInventoryManifest({ ...initialManifest(installation, root.template), portalBaseline: marker });
    const { logicalId, properties } = inventoryApplicationsOu(root.template);
    const revision = inventoryRevision(manifest);
    const ouId = root.physicalIds[logicalId];
    const nativeRootOutput = root.template.Outputs?.RootId as { Value?: unknown } | undefined;
    requireEvidence(nativeRootOutput?.Value === marker.rootId && properties.Name === 'Applications' && properties.ParentId === marker.rootId &&
      typeof ouId === 'string' && new RegExp(`^ou-${marker.rootId.slice(2)}-[a-z0-9]{8,32}$`).test(ouId) &&
      root.outputs.ApplicationsOuId === ouId && hasRevision(properties.Tags, revision));
    const nativeAccounts = new Set([installation.managementAccountId]);
    for (const identity of Object.values(original.accounts)) {
      const registered = manifest.accounts[identity.key];
      requireEvidence(registered);
      const { accountId: _accountId, ...immutable } = registered;
      requireEvidence(isDeepStrictEqual(immutable, identity));
      const native = verifyInventoryAccount(root, registered);
      requireEvidence(!nativeAccounts.has(native));
      nativeAccounts.add(native);
    }
    const createToken = genesisCreateToken(rootStackId, original);
    await requireCreateHistory(cfn, { rootStackId, rootId: marker.rootId, logicalId, ouId, revision: inventoryRevision(original),
      token: createToken, created: time(before.CreationTime),
      updated: before.StackStatus === 'UPDATE_COMPLETE' ? time(before.LastUpdatedTime) : undefined });
    await requireLiveOu(organizations, installation, ouId, revision);
    await requireNativeOuResource(cfn, rootStackId, logicalId, ouId);
    const after = await describeRoot(cfn, rootStackId, installationId);
    requireEvidence(isDeepStrictEqual(before, after));

    const evidenceId = createHash('sha256').update(JSON.stringify(['org-forge-portal-genesis-anchor-v1', rootStackId,
      installationId, createToken, ouId])).digest('hex');
    return Object.freeze({ version: 1, rootStackId, installationId, evidenceId });
  } catch {
    throw new Error('portal genesis anchor: native evidence unavailable');
  }
}
