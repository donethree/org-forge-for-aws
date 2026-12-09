import { createHash } from 'node:crypto';
import { ROOT_INVENTORY_STACK, parseInventoryManifest,
  type AccountIdentity, type CfnTemplate, type InstallationIdentity, type InventoryManifest, type OwnedStackSnapshot,
} from './types.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('inventory must contain serializable native template data');
  return serialized;
}

export function templateFingerprint(template: CfnTemplate): string {
  return createHash('sha256').update(canonical(template)).digest('hex');
}

export function initialManifest(installation: InstallationIdentity, bootstrap: CfnTemplate): InventoryManifest {
  const accounts: Record<string, AccountIdentity> = {};
  for (const [name, outputKey] of [['org-infra', 'OrgInfraAccountId'], ['source', 'SourceAccountId']]) {
    const output = bootstrap.Outputs?.[outputKey] as { Value?: { 'Fn::GetAtt'?: string[] } } | undefined;
    const [logicalId, attribute] = output?.Value?.['Fn::GetAtt'] ?? [];
    const resource = bootstrap.Resources[logicalId];
    if (resource?.Type !== 'AWS::Organizations::Account' || attribute !== 'AccountId') {
      throw new Error(`bootstrap is missing a native account output binding: ${outputKey}`);
    }
    const key = `foundation/${name}`;
    accounts[key] = { key, kind: 'foundation', stackName: ROOT_INVENTORY_STACK, logicalId, outputKey,
      accountName: resource.Properties?.AccountName as string, email: resource.Properties?.Email as string };
  }
  return parseInventoryManifest({ version: 1, installation, accounts, stacks: {} });
}

export function registerPending(
  manifest: InventoryManifest, templates: Record<string, CfnTemplate>, identities: AccountIdentity[],
  newProjectAccessStacks: ReadonlySet<string> = new Set(),
): InventoryManifest {
  const next = structuredClone(manifest);
  for (const name of newProjectAccessStacks) {
    if (Object.hasOwn(manifest.stacks, name) || !Object.hasOwn(templates, name)) {
      throw new Error(`fresh project provenance requires a new stack creation: ${name}`);
    }
  }
  for (const identity of identities) {
    const previous = next.accounts[identity.key];
    if (previous && canonical(previous) !== canonical(identity)) throw new Error(`conflicting identity intent: ${identity.key}`);
    next.accounts[identity.key] = structuredClone(identity);
  }
  for (const [name, template] of Object.entries(templates)) {
    if (name === ROOT_INVENTORY_STACK) throw new Error('root cannot register itself');
    const previous = next.stacks[name];
    if (previous) {
      if (previous.template && canonical(previous.template) !== canonical(template)) {
        throw new Error(`conflicting stack intent: ${name}`);
      }
      previous.template = structuredClone(template);
      previous.accountKeys = Object.values(next.accounts).filter((a) => a.stackName === name).map((a) => a.key).sort();
    } else {
      next.stacks[name] = { state: 'pending', template: structuredClone(template),
        accountKeys: Object.values(next.accounts).filter((a) => a.stackName === name).map((a) => a.key).sort(),
        ...(newProjectAccessStacks.has(name) ? { templateVersion: '1.0' } : {}) };
    }
    for (const key of next.stacks[name].accountKeys) {
      const account = next.accounts[key];
      const resource = template.Resources[account.logicalId];
      if (resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.AccountName !== account.accountName ||
          resource.Properties?.Email !== account.email) throw new Error(`planned template disagrees with identity intent: ${key}`);
    }
  }
  return parseInventoryManifest(next);
}

export function promoteOwned(manifest: InventoryManifest, snapshots: OwnedStackSnapshot[]): InventoryManifest {
  const next = structuredClone(manifest);
  for (const snapshot of snapshots) {
    const registration = next.stacks[snapshot.stackName];
    if (!registration || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(snapshot.status) ||
        snapshot.tags['org-forge:installation'] !== next.installation.installationId) {
      throw new Error(`cannot promote unverified stack: ${snapshot.stackName}`);
    }
    for (const key of registration.accountKeys) {
      const identity = next.accounts[key];
      const resource = snapshot.template.Resources[identity.logicalId];
      const id = snapshot.physicalIds[identity.logicalId];
      if (!id || !/^\d{12}$/.test(id) || snapshot.outputs[identity.outputKey] !== id ||
          (identity.accountId !== undefined && identity.accountId !== id) || resource?.Type !== 'AWS::Organizations::Account' ||
          resource.Properties?.AccountName !== identity.accountName || resource.Properties?.Email !== identity.email) {
        throw new Error(`cannot promote account without matching physical identity: ${key}`);
      }
      identity.accountId = id;
    }
    const { template: _discarded, ...retained } = registration;
    next.stacks[snapshot.stackName] = { ...retained, state: 'owned' };
  }
  return parseInventoryManifest(next);
}

export function manifestTemplate(root: CfnTemplate, manifest: InventoryManifest): CfnTemplate {
  const next = parseInventoryManifest(manifest);
  const existing = root.Metadata?.OrgForgeInventory;
  if (existing) {
    const old = parseInventoryManifest(existing);
    if (canonical(old.installation) !== canonical(next.installation)) throw new Error('cannot change installation identity');
    for (const [name, registration] of Object.entries(old.stacks)) {
      if (next.stacks[name]?.templateVersion !== registration.templateVersion) {
        throw new Error(`cannot change project creation provenance: ${name}`);
      }
    }
    for (const [name, registration] of Object.entries(next.stacks)) {
      if (!old.stacks[name] && registration.templateVersion && registration.state !== 'pending') {
        throw new Error(`project creation provenance requires a pending intent: ${name}`);
      }
    }
    for (const [name, prior] of Object.entries(old.scpStates ?? {})) {
      const current = next.scpStates?.[name];
      if (!current || prior.targetId !== current.targetId || prior.stackId !== null && prior.stackId !== current.stackId ||
          Object.entries(prior.policyIds).some(([logicalId, id]) => current.policyIds[logicalId] !== id) ||
          (!prior.pending && current.appliedFingerprint !== prior.appliedFingerprint) ||
          (prior.pending && !current.pending && (!old.stacks[name].template || current.appliedFingerprint !== templateFingerprint(old.stacks[name].template)))) {
        throw new Error(`cannot forget or change historical SCP identity: ${name}`);
      }
    }
    for (const [key, identity] of Object.entries(old.accounts)) {
      const current = next.accounts[key];
      if (!current || canonical({ ...identity, accountId: undefined }) !== canonical({ ...current, accountId: undefined }) ||
          (identity.accountId !== undefined && identity.accountId !== current.accountId)) {
        throw new Error(`cannot forget or change historical account identity: ${key}`);
      }
    }
    const rank = { pending: 0, 'closure-requested': 1, closed: 2 };
    for (const [id, receipt] of Object.entries(old.retirements ?? {})) {
      const current = next.retirements?.[id];
      if (!current || canonical({ ...receipt, state: undefined }) !== canonical({ ...current, state: undefined }) || rank[current.state] < rank[receipt.state]) {
        throw new Error(`cannot forget, rewrite or regress historical retirement: ${id}`);
      }
    }
    for (const [id, receipt] of Object.entries(next.retirements ?? {})) {
      if (!old.retirements?.[id] && receipt.state !== 'pending') throw new Error(`retirement requires a prior closure intent: ${id}`);
    }
  }
  const result = structuredClone(root);
  const output = result.Outputs?.ApplicationsOuId as { Value?: { Ref?: string } } | undefined;
  const logicalId = output?.Value?.Ref;
  const ou = logicalId && result.Resources[logicalId];
  if (!ou || ou.Type !== 'AWS::Organizations::OrganizationalUnit' || !ou.Properties) {
    throw new Error('missing native ApplicationsOuId binding for manifest revision');
  }
  const revision = createHash('sha256').update(canonical(next)).digest('hex');
  const tags = (ou.Properties.Tags ?? []) as { Key: string; Value: unknown }[];
  if (!Array.isArray(tags)) throw new Error('unsupported native OU tags');
  ou.Properties.Tags = [...tags.filter((t) => t.Key !== 'org-forge:inventory-revision'),
    { Key: 'org-forge:inventory-revision', Value: revision }];
  result.Metadata = { ...result.Metadata, OrgForgeInventory: next };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > 51_200 || Object.keys(result.Resources).length > 500 ||
      Object.keys(result.Outputs ?? {}).length > 200) throw new Error('native inventory template capacity limit exceeded');
  return result;
}

export async function persistManifest(
  deps: { read: () => Promise<OwnedStackSnapshot>; deploy: (template: CfnTemplate) => Promise<void> },
  expectedFingerprint: string, next: InventoryManifest,
): Promise<void> {
  const snapshot = await deps.read();
  if (snapshot.stackName !== ROOT_INVENTORY_STACK || snapshot.tags['org-forge:installation'] !== next.installation.installationId ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'].includes(snapshot.status)) {
    throw new Error('root ownership or status does not permit manifest update');
  }
  if (templateFingerprint(snapshot.template) !== expectedFingerprint) throw new Error('root template changed: concurrent update or stale inventory');
  const template = manifestTemplate(snapshot.template, next);
  if (templateFingerprint(template) !== expectedFingerprint) await deps.deploy(template);
}
