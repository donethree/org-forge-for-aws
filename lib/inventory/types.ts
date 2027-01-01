import { z } from 'zod';
import { deploymentTargetSchema, type DeploymentTarget } from '../pipeline/deployment-target.js';
import { MGMT_ASSIGNMENTS_STACK } from '../access/permission-set-outputs.js';
import { projectStackName } from '../config/names.js';
import { CLOUDTRAIL_STACK } from '../cloudtrail/names.js';
import { cloudTrailOwnershipSchema, type CloudTrailOwnershipState } from '../cloudtrail/ownership.js';

export const ROOT_INVENTORY_STACK = 'OrgForgeBootstrapStack';

export interface InstallationIdentity {
  installationId: string;
  managementAccountId: string;
  organizationId: string;
  organizationName: string;
  homeRegion: string;
}

export function isNativeRootStackArn(value: unknown, installation: InstallationIdentity): value is string {
  const prefix = `arn:aws:cloudformation:${installation.homeRegion}:${installation.managementAccountId}:stack/${ROOT_INVENTORY_STACK}/`;
  return typeof value === 'string' && value.startsWith(prefix) && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value.slice(prefix.length));
}

const portalBaselineSchema = z.strictObject({ version: z.literal(1), kind: z.literal('organization-created'), rootId: z.string().regex(/^r-[a-z0-9]{4,32}$/) });

export interface CfnResource {
  Type: string;
  Properties?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface CfnTemplate {
  Resources: Record<string, CfnResource>;
  Outputs?: Record<string, unknown>;
  Metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AccountIdentity {
  key: string;
  kind: 'foundation' | 'project';
  projectKey?: string;
  envKey?: string;
  stackName: string;
  logicalId: string;
  outputKey: string;
  accountName: string;
  email: string;
  accountId?: string;
}
export interface InventoryManifest {
  version: 1;
  installation: InstallationIdentity;
  /** Organization creation in the original bootstrap, not portal installation state. */
  portalBaseline?: z.infer<typeof portalBaselineSchema>;
  /** Root is implicit, never embedded into its own manifest. */
  stacks: Record<string, {
    state: 'pending' | 'owned' | 'deleting';
    /** Required for pending creation; owned templates are read from CloudFormation. */
    template?: CfnTemplate;
    accountKeys: string[];
    templateVersion?: '1.0';
  }>;
  accounts: Record<string, AccountIdentity>;
  /** Durable target/transition records, updated through the real root OU revision. */
  targets?: DeploymentTarget[];
  targetStates?: Record<string, { state: 'pending' | 'owned' | 'deleting'; template?: CfnTemplate; previousFingerprint?: string }>;
  /** Optional policy transactions share stack registration, but use separate proof and promotion. */
  scpStates?: Record<string, ScpStackRecord>;
  /** Dedicated native stacks across management and org-infra; never part of generic discovery. */
  cloudTrail?: CloudTrailOwnershipState;
  /** Management-owned closure intent/result; target history is never forgotten. */
  retirements?: Record<string, { accountKey: string; state: 'pending' | 'closure-requested' | 'closed';
    targets: Record<string, { stackId: string; templateFingerprint: string }> }>;
}
export interface ScpStackRecord {
  targetId: string;
  stackId: string | null;
  appliedFingerprint: string | null;
  policyIds: Record<string, string>;
  pending?: { previousFingerprint: string | null };
}
export interface OwnedStackSnapshot {
  stackName: string;
  stackId: string;
  status: string;
  template: CfnTemplate;
  outputs: Record<string, string>;
  physicalIds: Record<string, string>;
  tags: Record<string, string>;
}
export interface InventorySnapshot {
  manifest: InventoryManifest;
  stacks: Record<string, OwnedStackSnapshot>;
  accounts: Record<string, AccountIdentity>;
  /** Live Organizations State, populated by discovery, never trusted from source config. */
  accountStates?: Record<string, string>;
}
/** Current deployment selection, deliberately distinct from historical identities. */
export interface ActiveAccount {
  key: string;
  accountId: string;
  projectKey?: string;
  envKey?: string;
  regions: string[];
}

const nonempty = z.string().min(1);
const accountId = z.string().regex(/^\d{12}$/);
const installationSchema = z.object({
  installationId: nonempty,
  managementAccountId: accountId,
  organizationId: z.string().regex(/^o-[a-z0-9]+$/),
  organizationName: nonempty,
  homeRegion: nonempty,
}).strict().superRefine((value, ctx) => {
  if (value.installationId !== `org-forge:${value.managementAccountId}:${value.organizationId}`) {
    ctx.addIssue({ code: 'custom', message: 'installation ID does not match management account and organization' });
  }
});

const templateSchema = z.object({
  Resources: z.record(z.string(), z.object({ Type: nonempty, Properties: z.record(z.string(), z.unknown()).optional() }).passthrough()),
  Outputs: z.record(z.string(), z.unknown()).optional(),
  Metadata: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const identitySchema = z.object({
  key: nonempty,
  kind: z.enum(['foundation', 'project']),
  projectKey: nonempty.optional(),
  envKey: nonempty.optional(),
  stackName: nonempty,
  logicalId: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
  outputKey: z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/),
  accountName: nonempty,
  email: z.string().email(),
  accountId: accountId.optional(),
}).strict().superRefine((value, ctx) => {
  const valid = value.kind === 'foundation'
    ? /^foundation\/(org-infra|source|dns)$/.test(value.key) && !value.projectKey && !value.envKey
    : !!value.projectKey && !!value.envKey && value.key === `project/${value.projectKey}/${value.envKey}`;
  if (!valid) ctx.addIssue({ code: 'custom', message: 'account identity key and classification disagree' });
});

const manifestSchema = z.object({
  version: z.literal(1),
  installation: installationSchema,
  portalBaseline: portalBaselineSchema.optional(),
  stacks: z.record(z.string(), z.object({
    state: z.enum(['pending', 'owned', 'deleting']), template: templateSchema.optional(), accountKeys: z.array(nonempty),
    templateVersion: z.literal('1.0').optional(),
  }).strict()),
  accounts: z.record(z.string(), identitySchema),
  targets: z.array(deploymentTargetSchema).optional(),
  targetStates: z.record(z.string(), z.object({ state: z.enum(['pending', 'owned', 'deleting']), template: templateSchema.optional(),
    previousFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict()).optional(),
  scpStates: z.record(nonempty, z.strictObject({ targetId: z.string().regex(/^(?:r-[a-z0-9]{4,32}|ou-[a-z0-9]{4,32}-[a-z0-9]{8,32})$/),
    stackId: nonempty.nullable(), appliedFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
    policyIds: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/), z.string().regex(/^p-[a-zA-Z0-9_]{1,128}$/)),
    pending: z.strictObject({ previousFingerprint: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).optional() })).optional(),
  cloudTrail: cloudTrailOwnershipSchema.optional(),
  retirements: z.record(accountId, z.object({ accountKey: nonempty, state: z.enum(['pending', 'closure-requested', 'closed']),
    targets: z.record(nonempty, z.object({ stackId: nonempty, templateFingerprint: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
  }).strict()).optional(),
}).strict().superRefine((manifest, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (manifest.stacks[ROOT_INVENTORY_STACK]) issue('root stack cannot be embedded in its own manifest');
  if (manifest.stacks[CLOUDTRAIL_STACK]) issue('dedicated CloudTrail stack cannot be registered in generic inventory');
  for (const kind of ['archive', 'trail'] as const) {
    const receipt = manifest.cloudTrail?.[kind];
    const expectedAccount = kind === 'archive' ? manifest.accounts['foundation/org-infra']?.accountId : manifest.installation.managementAccountId;
    if (receipt && (receipt.accountId !== expectedAccount || receipt.region !== manifest.installation.homeRegion)) {
      issue(`foreign CloudTrail ${kind} receipt account or region`);
    }
  }
  const ids = new Set([manifest.installation.managementAccountId]);
  const bindings = new Set<string>();
  const emails = new Set<string>();
  const targetKeys = new Set<string>();
  const policyIds = new Set<string>();
  for (const [name, record] of Object.entries(manifest.scpStates ?? {})) {
    const registration = manifest.stacks[name];
    if (!/^(?:OrgForgeScpCatalog-[a-f0-9]{64}|OrgForgePoliciesStack)$/.test(name) || !registration || registration.accountKeys.length ||
        (record.pending ? !registration.template || registration.state !== (record.stackId ? 'owned' : 'pending') ||
          record.pending.previousFingerprint !== record.appliedFingerprint : !record.stackId || registration.state !== 'owned') ||
        (record.appliedFingerprint === null) !== (record.stackId === null)) {
      issue(`invalid SCP native stack checkpoint: ${name}`);
    }
    if (record.stackId && !record.stackId.startsWith(`arn:aws:cloudformation:${manifest.installation.homeRegion}:${manifest.installation.managementAccountId}:stack/${name}/`)) {
      issue(`foreign SCP stack identity: ${name}`);
    }
    if ((!record.stackId && Object.keys(record.policyIds).length) || (!record.pending && !Object.keys(record.policyIds).length)) issue(`incomplete SCP physical identities: ${name}`);
    for (const id of Object.values(record.policyIds)) {
      if (policyIds.has(id)) issue(`duplicate SCP physical identity: ${id}`);
      policyIds.add(id);
    }
  }
  const knownAccounts = new Set([manifest.installation.managementAccountId, ...Object.values(manifest.accounts).flatMap((a) => a.accountId ? [a.accountId] : [])]);
  for (const target of manifest.targets ?? []) {
    if (targetKeys.has(target.key)) issue(`duplicate deployment target: ${target.key}`);
    targetKeys.add(target.key);
    if (!knownAccounts.has(target.accountId)) issue(`deployment target account is not in native inventory: ${target.key}`);
    if ((target.kind === 'management') !== (target.accountId === manifest.installation.managementAccountId)) issue(`deployment target account/kind mismatch: ${target.key}`);
  }
  for (const [key, state] of Object.entries(manifest.targetStates ?? {})) {
    const target = manifest.targets?.find((t) => t.key === key);
    if (!target) { issue(`unregistered native target state: ${key}`); continue; }
    if (state.state === 'pending' && !state.template) issue(`pending target needs its planned template: ${key}`);
    if (state.template && !Object.keys(state.template.Resources).length) issue(`native target intent cannot be empty: ${key}`);
    if (state.state === 'deleting' && (target.purpose !== 'assignments' || target.action !== 'delete')) issue(`unsafe native target deletion intent: ${key}`);
    if (state.state === 'deleting' && (state.template || state.previousFingerprint)) issue(`deletion cannot carry stale update intent: ${key}`);
  }
  for (const [id, receipt] of Object.entries(manifest.retirements ?? {})) {
    const identity = manifest.accounts[receipt.accountKey];
    if (identity?.kind !== 'project' || identity.accountId !== id) issue(`retirement must belong to an owned project account: ${id}`);
    const targets = (manifest.targets ?? []).filter((t) => t.accountId === id);
    if (targets.length !== Object.keys(receipt.targets).length) issue(`retirement evidence must cover historical targets: ${id}`);
    for (const target of targets) {
      const evidence = receipt.targets[target.key]; const state = manifest.targetStates?.[target.key];
      if (target.kind !== 'member' || !['baseline', 'author-bridge'].includes(target.purpose) || target.action !== 'deactivate' ||
          state?.state !== 'owned' || state.template || state.previousFingerprint || !evidence ||
          !evidence.stackId.startsWith(`arn:aws:cloudformation:${target.region}:${id}:stack/${target.stackName}/`)) {
        issue(`retirement needs completed owned deactivation evidence: ${target.key}`);
      }
    }
    for (const key of Object.keys(receipt.targets)) if (!targets.some((t) => t.key === key)) issue(`unregistered retirement evidence: ${key}`);
  }
  for (const [key, identity] of Object.entries(manifest.accounts)) {
    if (key !== identity.key) issue(`account map key disagrees with identity: ${key}`);
    if (identity.accountId) {
      if (ids.has(identity.accountId)) issue(`duplicate or management account ID: ${identity.accountId}`);
      ids.add(identity.accountId);
    }
    for (const binding of [`resource:${identity.stackName}:${identity.logicalId}`, `output:${identity.stackName}:${identity.outputKey}`]) {
      if (bindings.has(binding)) issue(`duplicate account binding: ${binding}`);
      bindings.add(binding);
    }
    if (emails.has(identity.email.toLowerCase())) issue(`duplicate account email: ${identity.email}`);
    emails.add(identity.email.toLowerCase());
    if (identity.stackName !== ROOT_INVENTORY_STACK) {
      const owner = manifest.stacks[identity.stackName];
      if (!owner?.accountKeys.includes(key)) issue(`unregistered account owner/binding: ${key}`);
      if (owner?.state === 'owned' && !identity.accountId) {
        const planned = owner.template?.Resources[identity.logicalId];
        if (planned?.Type !== 'AWS::Organizations::Account' || planned.Properties?.Email !== identity.email ||
            planned.Properties?.AccountName !== identity.accountName) issue(`owned account missing physical ID or planned addition: ${key}`);
      }
    } else if (identity.kind !== 'foundation' || !['foundation/org-infra', 'foundation/source'].includes(key)) {
      issue(`unsupported bootstrap account binding: ${key}`);
    }
  }
  for (const [name, stack] of Object.entries(manifest.stacks)) {
    if (stack.templateVersion && (!/^OrgForgeProject[A-Za-z0-9]+Stack[a-f0-9]{12}$/.test(name) || stack.accountKeys.some((key) => {
      const account = manifest.accounts[key];
      return !account?.projectKey || projectStackName(account.projectKey) !== name;
    }))) issue(`invalid fresh project creation provenance: ${name}`);
    if (stack.state === 'deleting' && (name !== MGMT_ASSIGNMENTS_STACK || stack.accountKeys.length ||
        !manifest.targets?.some((t) => t.stackName === name && t.kind === 'management' && t.purpose === 'assignments' && t.action === 'delete' && manifest.targetStates?.[t.key]?.state === 'deleting'))) {
      issue(`only the management assignment-only stack can have deletion intent: ${name}`);
    }
    if (stack.state === 'pending' && !stack.template) issue(`pending stack requires planned template: ${name}`);
    if (new Set(stack.accountKeys).size !== stack.accountKeys.length) issue(`duplicate account registration: ${name}`);
    for (const key of stack.accountKeys) {
      if (manifest.accounts[key]?.stackName !== name) issue(`invalid account registration: ${name}/${key}`);
    }
  }
});

export function installationIdentity(input: Omit<InstallationIdentity, 'installationId'>): InstallationIdentity {
  return installationSchema.parse({ ...input, installationId: `org-forge:${input.managementAccountId}:${input.organizationId}` });
}

export function parseInventoryManifest(input: unknown): InventoryManifest {
  return manifestSchema.parse(input);
}
