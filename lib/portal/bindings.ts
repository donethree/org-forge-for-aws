import { isDeepStrictEqual } from 'node:util';
import type { ListAccountAssignmentsCommandInput } from '@aws-sdk/client-sso-admin';
import { assignmentLogicalId } from '../access/assignment-stack.js';
import { DELEGATED_ACCESS_STACK, groupOutputKey, MGMT_ASSIGNMENTS_STACK, MGMT_OWNERSHIP_STACK, permissionSetOutputKey } from '../access/permission-set-outputs.js';
import type { OrganizationConfig } from '../config/schema.js';
import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { loadInventory, type InventoryReader } from '../inventory/read-inventory.js';
import { assertImmutableIdentities } from '../inventory/reconcile.js';
import { ROOT_INVENTORY_STACK, type InstallationIdentity, type OwnedStackSnapshot } from '../inventory/types.js';
import type { DeploymentTarget } from '../pipeline/deployment-target.js';
import type { PortalClosedFoundationData, PortalEntitlement } from './contracts.js';
import { closedPortalBindingDataSchema, organizationPipelineArn, organizationPipelineName } from './binding-data.js';

export { validatePortalPipelineProjection } from './binding-data.js';
const adminSet = 'OrganizationAdmin';
const adminGroup = 'OrgAdmins';
const accountId = /^\d{12}$/;
const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const groupIdPattern = new RegExp(`^(?:[a-f0-9]{10}-)?${uuid}$`);
const good = ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'IMPORT_COMPLETE'];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

type FoundationInput = {
  /** Pinned by the caller from live installation discovery, never generated-config hints. */
  installation: InstallationIdentity;
  config: OrganizationConfig;
  inventoryReader: InventoryReader;
  readMemberStack(target: DeploymentTarget): Promise<OwnedStackSnapshot | null>;
  readAccount(account: string): Promise<{ accountId: string; state: string }>;
};

type Input = FoundationInput & {
  orgInfraAccountId: string;
  /** The verified primary instance, not a region selected by desired deployment intent. */
  identityCenter: { instanceArn: string; identityStoreId: string; region: string; ownerAccountId: string };
  /** Must read as the intended same-account application reader; do not substitute management visibility. */
  readAssignments(region: string, args: ListAccountAssignmentsCommandInput): Promise<unknown>;
};

async function readFoundation(input: FoundationInput, expectedOrgInfraAccountId?: string) {
  const { config, installation } = input;
  const { managementAccountId, homeRegion, installationId } = installation;
  if (!SUPPORTED_REGIONS.has(homeRegion)) throw new Error('portal foundation coordinates are invalid');
  const inventory = await loadInventory(input.inventoryReader, installation, 'steady');
  const orgInfra = inventory?.accounts['foundation/org-infra'];
  const orgInfraAccountId = orgInfra?.accountId;
  if (!inventory || !orgInfra || !orgInfraAccountId || orgInfra.stackName !== ROOT_INVENTORY_STACK || !accountId.test(orgInfraAccountId) ||
      (expectedOrgInfraAccountId !== undefined && expectedOrgInfraAccountId !== orgInfraAccountId)) {
    throw new Error('portal org-infra account is not inventory-owned');
  }
  assertImmutableIdentities(config, inventory);

  const read = async (kind: 'management' | 'member', name: string, purpose: DeploymentTarget['purpose']) => {
    const account = kind === 'management' ? managementAccountId : orgInfraAccountId;
    const key = `${kind}/${account}/${homeRegion}/${name}`;
    const target = inventory.manifest.targets?.find((t) => t.key === key);
    const state = inventory.manifest.targetStates?.[key];
    if (!target || target.purpose !== purpose || !['deploy', 'preserve'].includes(target.action) || state?.state !== 'owned' ||
        state.template !== undefined || state.previousFingerprint !== undefined ||
        kind === 'management' && inventory.manifest.stacks[name]?.state !== 'owned') throw new Error(`portal ${name} lacks settled registered ownership`);
    const native = kind === 'management' ? inventory.stacks[name] : await input.readMemberStack(target);
    const prefix = `arn:aws:cloudformation:${homeRegion}:${account}:stack/${name}/`;
    if (!native || native.stackName !== name || !native.stackId.startsWith(prefix) || !new RegExp(`^${uuid}$`).test(native.stackId.slice(prefix.length)) ||
        native.tags['org-forge:installation'] !== installationId || !good.includes(native.status)) throw new Error(`portal ${name} native ownership mismatch`);
    return native;
  };
  const pipe = await read('member', 'OrganizationPipelineStack', 'pipeline');
  const pipelineResources = Object.entries(pipe.template.Resources).filter(([, r]) => r.Type === 'AWS::CodePipeline::Pipeline');
  if (pipelineResources.length !== 1 || pipelineResources[0][1].Properties?.Name !== organizationPipelineName ||
      pipe.physicalIds[pipelineResources[0][0]] !== organizationPipelineName) {
    throw new Error('portal organization pipeline native identity is unproven');
  }

  const requireActive = async (id: string) => {
    const current = await input.readAccount(id);
    if (current?.accountId !== id || current.state !== 'ACTIVE') throw new Error('portal projection requires exact live ACTIVE account evidence');
  };
  await requireActive(orgInfraAccountId);
  const projects = await Promise.all(config.projects.map(async (project) => {
    const candidates = [
      { key: 'beta', enabled: project.environments.beta?.enabled }, { key: 'prod', enabled: project.environments.prod?.enabled },
      ...(project.environments.sandbox ?? []).map(({ name, enabled }) => ({ key: name, enabled })),
    ];
    const environments = [];
    for (const { key, enabled } of candidates) {
      if (!enabled) continue;
      const identity = inventory.accounts[`project/${project.key}/${key}`];
      const owner = identity && inventory.manifest.stacks[identity.stackName];
      // loadInventory may retain a recorded ID for a pending owner that has no live stack.
      // Where the owner exists, loadInventory verifies the account resource, physical ID and output.
      if (!identity?.accountId || owner?.state !== 'owned' || owner.template !== undefined || !inventory.stacks[identity.stackName]) {
        throw new Error('portal project account lacks settled native ownership');
      }
      const id = identity.accountId;
      if (inventory.manifest.retirements?.[id]) throw new Error('portal project account is retired');
      await requireActive(id);
      environments.push({ key, accountId: id });
    }
    // Repository and external pipeline registrations require separate live proof. A source-config name is not proof.
    return { key: project.key, name: project.key, environments };
  }));
  const data = closedPortalBindingDataSchema.parse({ version: 1, managementAccountId, orgInfraAccountId, homeRegion,
    organizationPipelineArn: organizationPipelineArn(homeRegion, orgInfraAccountId), projects, projectPipelines: [] });
  return { data, read };
}

/** Foundation only. Does not read or establish visibility of runtime entitlements. */
export async function readPortalFoundationData(input: FoundationInput): Promise<PortalClosedFoundationData> {
  return (await readFoundation(input)).data;
}

/** Trusted-reader primitive; not an SDK adapter or authority to activate. */
export async function readPortalFoundationProjection(input: Input): Promise<{
  entitlement: PortalEntitlement; identityStoreOwnerAccountId: string; data: PortalClosedFoundationData;
}> {
  const { identityCenter: center, orgInfraAccountId, installation: { managementAccountId } } = input;
  if (!input.config.identity.enabled || !accountId.test(orgInfraAccountId)) throw new Error('portal foundation coordinates are invalid');
  const { data, read } = await readFoundation(input, orgInfraAccountId);
  const instance = /^arn:aws:sso:::instance\/(ssoins-[a-f0-9]{16})$/.exec(center.instanceArn);
  if (!instance || !/^(?:d-[a-f0-9]{10}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(center.identityStoreId) ||
      center.ownerAccountId !== managementAccountId || !SUPPORTED_REGIONS.has(center.region)) throw new Error('verified portal identity instance is required');
  const owner = await read('management', MGMT_OWNERSHIP_STACK, 'identity-resources');
  const sets = Object.entries(owner.template.Resources).filter(([, r]) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === adminSet);
  const setKey = permissionSetOutputKey(adminSet);
  const permissionSetArn = owner.outputs[setKey];
  if (sets.length !== 1 || sets[0][1].Properties?.InstanceArn !== center.instanceArn ||
      !new RegExp(`^arn:aws:sso:::permissionSet/${instance[1]}/ps-[a-f0-9]{16}$`).test(permissionSetArn ?? '') ||
      !outputMatches(owner, setKey, sets[0][0], 'PermissionSetArn') ||
      ![permissionSetArn, `${permissionSetArn}|${center.instanceArn}`].includes(owner.physicalIds[sets[0][0]])) {
    throw new Error('portal OrganizationAdmin permission set is not proven by native ownership');
  }
  const directory = await read('member', DELEGATED_ACCESS_STACK, 'identity-resources');
  const groups = Object.entries(directory.template.Resources).filter(([, r]) => r.Type === 'AWS::IdentityStore::Group' && r.Properties?.DisplayName === adminGroup);
  const groupKey = groupOutputKey(adminGroup);
  const groupId = directory.outputs[groupKey];
  if (groups.length !== 1 || groups[0][1].Properties?.IdentityStoreId !== center.identityStoreId || !groupIdPattern.test(groupId ?? '') ||
      !outputMatches(directory, groupKey, groups[0][0], 'GroupId') ||
      ![groupId, `${groupId}|${center.identityStoreId}`, `${center.identityStoreId}|${groupId}`].includes(directory.physicalIds[groups[0][0]])) {
    throw new Error('portal OrgAdmins group is not proven by native ownership');
  }
  const assignments = await read('management', MGMT_ASSIGNMENTS_STACK, 'assignments');
  const bindingId = assignmentLogicalId({ group: adminGroup, permissionSet: adminSet, targetAccountId: orgInfraAccountId });
  const entry = assignments.template.Resources[bindingId];
  if (entry?.Type !== 'AWS::SSO::Assignment' || !assignments.physicalIds[bindingId]?.trim() || !isDeepStrictEqual(entry.Properties, {
    InstanceArn: center.instanceArn, PermissionSetArn: permissionSetArn, PrincipalType: 'GROUP', PrincipalId: groupId,
    TargetType: 'AWS_ACCOUNT', TargetId: orgInfraAccountId,
  })) throw new Error('portal organization admin assignment is not native-owned for org-infra');
  await requireAssignment(input, { groupId, permissionSetArn });

  return { entitlement: { instanceArn: center.instanceArn, identityStoreId: center.identityStoreId, groupId, permissionSetArn,
    orgInfraAccountId, identityCenterRegion: center.region }, identityStoreOwnerAccountId: center.ownerAccountId, data };
}

function outputMatches(stack: OwnedStackSnapshot, key: string, logical: string, attr: string): boolean {
  const output = stack.template.Outputs?.[key];
  return record(output) && isDeepStrictEqual(output.Value, { 'Fn::GetAtt': [logical, attr] });
}

async function requireAssignment(input: Input, binding: { groupId: string; permissionSetArn: string }): Promise<void> {
  const seen = new Set<string>();
  const principals = new Set<string>();
  let token: string | undefined;
  try {
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const page = await input.readAssignments(input.identityCenter.region, { AccountId: input.orgInfraAccountId, InstanceArn: input.identityCenter.instanceArn,
        PermissionSetArn: binding.permissionSetArn, ...(token === undefined ? {} : { NextToken: token }) });
      if (!record(page) || !Array.isArray(page.AccountAssignments)) throw new Error();
      for (const row of page.AccountAssignments) {
        if (!record(row) || row.AccountId !== input.orgInfraAccountId || row.PermissionSetArn !== binding.permissionSetArn ||
            (row.PrincipalType !== 'GROUP' && row.PrincipalType !== 'USER') || typeof row.PrincipalId !== 'string' || !groupIdPattern.test(row.PrincipalId)) throw new Error();
        const key = `${row.PrincipalType}/${row.PrincipalId}`;
        if (principals.has(key)) throw new Error();
        principals.add(key);
      }
      const next = page.NextToken;
      if (next === undefined) {
        if (principals.has(`GROUP/${binding.groupId}`)) return;
        break;
      }
      if (typeof next !== 'string' || !next.trim() || seen.has(next)) throw new Error();
      seen.add(next);
      token = next;
    }
  } catch { /* Do not report service payloads or pagination tokens. */ }
  throw new Error('exact portal organization admin assignment readback is missing or incomplete');
}
