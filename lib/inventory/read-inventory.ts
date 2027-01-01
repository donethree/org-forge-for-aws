import {
  ROOT_INVENTORY_STACK, parseInventoryManifest,
  type AccountIdentity, type CfnTemplate, type InstallationIdentity, type InventorySnapshot, type OwnedStackSnapshot,
} from './types.js';

export interface InventoryReader {
  readStack(name: string, pendingScpCreate?: PendingScpCreate): Promise<OwnedStackSnapshot | null>;
  listOwnedStackNames(installationId: string): Promise<string[]>;
}

export interface PendingScpCreate { name: string; template: CfnTemplate; installation: InstallationIdentity }

export function pendingScpCreate(manifest: InventorySnapshot['manifest'], name: string): PendingScpCreate | undefined {
  const registration = manifest.stacks[name];
  const receipt = manifest.scpStates?.[name];
  if (receipt?.pending && receipt.stackId === null && registration?.state === 'pending' && registration.template) {
    return { name, template: registration.template, installation: manifest.installation };
  }
}

const goodStates = new Set(['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE']);

function validateStack(stack: OwnedStackSnapshot, expected: InstallationIdentity, name: string, deleting = false): void {
  if (!goodStates.has(stack.status) && !(deleting && stack.status === 'DELETE_IN_PROGRESS')) {
    throw new Error(`inventory stack ${name} is ${stack.status}: recovery: inspect CloudFormation before retrying`);
  }
  const arnParts = stack.stackId.split(':');
  if (stack.stackName !== name || arnParts[2] !== 'cloudformation' || arnParts[3] !== expected.homeRegion ||
      arnParts[4] !== expected.managementAccountId || !arnParts.slice(5).join(':').startsWith(`stack/${name}/`)) {
    throw new Error(`inventory stack ${name} does not belong to the expected account/region`);
  }
  if (stack.tags['org-forge:installation'] !== expected.installationId) {
    throw new Error(`inventory stack ${name} has foreign or missing installation ownership`);
  }
}

export function verifyInventoryRoot(root: OwnedStackSnapshot, expected: InstallationIdentity) {
  validateStack(root, expected, ROOT_INVENTORY_STACK);
  const manifest = parseInventoryManifest(root.template.Metadata?.OrgForgeInventory);
  for (const key of Object.keys(expected) as (keyof InstallationIdentity)[]) {
    if (manifest.installation[key] !== expected[key]) throw new Error(`installation mismatch: ${key}`);
  }
  return manifest;
}

export function verifyInventoryAccount(owner: OwnedStackSnapshot, account: AccountIdentity): string {
  const resource = owner.template.Resources[account.logicalId];
  if (resource?.Type !== 'AWS::Organizations::Account' || resource.Properties?.AccountName !== account.accountName ||
      resource.Properties?.Email !== account.email) {
    throw new Error(`account ${account.key} native resource identity disagrees with inventory`);
  }
  const physicalId = owner.physicalIds[account.logicalId];
  if (!physicalId || !/^\d{12}$/.test(physicalId) || owner.outputs[account.outputKey] !== physicalId ||
      (account.accountId !== undefined && account.accountId !== physicalId)) {
    throw new Error(`account ${account.key} physical ID and output disagree or are missing`);
  }
  return physicalId;
}

/** Reads native ownership, never substitutes a checked-in generated account ID. */
export async function loadInventory(
  reader: InventoryReader,
  expected: InstallationIdentity,
  mode: 'bootstrap' | 'steady',
): Promise<InventorySnapshot | null> {
  const root = await reader.readStack(ROOT_INVENTORY_STACK);
  if (!root) {
    if (mode === 'bootstrap' && (await reader.listOwnedStackNames(expected.installationId)).length === 0) return null;
    throw new Error('missing root inventory stack: recovery: inspect existing ownership; do not recreate accounts');
  }
  const manifest = verifyInventoryRoot(root, expected);
  const stacks: Record<string, OwnedStackSnapshot> = { [ROOT_INVENTORY_STACK]: root };
  for (const [name, registration] of Object.entries(manifest.stacks)) {
    const stack = await reader.readStack(name, pendingScpCreate(manifest, name));
    if (!stack) {
      if (registration.state === 'pending' || registration.state === 'deleting') continue;
      throw new Error(`missing owned inventory stack ${name}: recovery required`);
    }
    validateStack(stack, expected, name, registration.state === 'deleting');
    stacks[name] = stack;
  }
  for (const name of await reader.listOwnedStackNames(expected.installationId)) {
    if (name !== ROOT_INVENTORY_STACK && !manifest.stacks[name]) {
      throw new Error(`unregistered owned stack ${name}: recovery: inspect ownership before continuing`);
    }
  }
  const accounts = structuredClone(manifest.accounts);
  const discoveredIds = new Set([expected.managementAccountId]);
  for (const [key, account] of Object.entries(accounts)) {
    const owner = stacks[account.stackName];
    if (!owner) continue; // A registered pending creation has no physical identity yet.
    const resource = owner.template.Resources[account.logicalId];
    const planned = manifest.stacks[account.stackName]?.template?.Resources[account.logicalId];
    if (!resource && !account.accountId && planned?.Type === 'AWS::Organizations::Account' &&
        planned.Properties?.AccountName === account.accountName && planned.Properties?.Email === account.email) continue;
    const physicalId = verifyInventoryAccount(owner, account);
    if (discoveredIds.has(physicalId)) throw new Error(`duplicate discovered account ID for ${key}`);
    discoveredIds.add(physicalId);
    account.accountId = physicalId;
  }
  return { manifest, stacks, accounts };
}
