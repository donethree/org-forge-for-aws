import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { App } from 'aws-cdk-lib';
import {
  CreateChangeSetCommand, ExecuteChangeSetCommand, CreateStackInstancesCommand, DescribeStackInstanceCommand, DescribeStackSetOperationCommand, DescribeStacksCommand,
  paginateListStackSetOperationResults, paginateListStacks, paginateListStackResources, type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { DescribeAccountCommand, DescribeOrganizationCommand, MoveAccountCommand, paginateListParents, paginateListAccountsForParent,
  paginateListOrganizationalUnitsForParent, type OrganizationsClient } from '@aws-sdk/client-organizations';
import { paginateListAccountAssignments, paginateListInstances, type SSOAdminClient } from '@aws-sdk/client-sso-admin';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { DIAGNOSTICS_GROUP, DIAGNOSTICS_PERMISSION_SET } from '../access/diagnostics-model.js';
import { accessId, DELEGATED_ACCESS_STACK, groupOutputKey, MGMT_OWNERSHIP_STACK, permissionSetOutputKey } from '../access/permission-set-outputs.js';
import { createReadyChangeSet, waitForCloudFormation } from '../bootstrap/change-sets.js';
import type { AwsCredentialIdentityProvider } from '../bootstrap/credentials.js';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import { templateFingerprint } from '../inventory/manifest.js';
import { ROOT_INVENTORY_STACK, type CfnTemplate, type InventorySnapshot, type OwnedStackSnapshot } from '../inventory/types.js';
import { MemberBaselineStack } from '../members/member-baseline-stack.js';
import { IMPORT_INSTALLATION_TAG, memberEntryRoleName, type ImportBinding } from './contracts.js';
import { ensureImportPlacement, qualifyImport, type EligibleImport, type ImportEligibilityDeps, type ImportPlacementDeps } from './eligibility.js';
import { assertReceiptTransition, importOuStackName, parseImportReceipt, renderImportOuTemplate, type ImportReceipt } from './inventory.js';
import { ensureImportedMemberAccess, type ImportAssignment } from './member-access.js';
import type { ImportReconcileDeps } from './reconcile.js';
import { ensureImportInstance } from './stackset-instance.js';
import { createImportStack } from './native-stack-create.js';

async function notFound<T>(fn: () => Promise<T>, code: string): Promise<T | undefined> {
  try { return await fn(); }
  catch (error) { if (!(error instanceof Error) || error.name !== code) throw error; return undefined; }
}

export function importOrganizationsReaders(orgs: OrganizationsClient): ImportEligibilityDeps {
  return {
    async readOrganization() { return (await orgs.send(new DescribeOrganizationCommand({}))).Organization; },
    readAccount: (AccountId) => notFound(async () => (await orgs.send(new DescribeAccountCommand({ AccountId }))).Account, 'AccountNotFoundException'),
    async readParent(ChildId) {
      const ids: (string | undefined)[] = [];
      for await (const page of paginateListParents({ client: orgs, stopOnSameToken: true }, { ChildId })) ids.push(...(page.Parents ?? []).map((p) => p.Id));
      if (ids.length !== 1 || !ids[0]) throw new Error('cannot prove a unique live parent');
      return ids[0];
    },
    async listChildOus(ParentId) {
      const ous = [];
      for await (const page of paginateListOrganizationalUnitsForParent({ client: orgs }, { ParentId })) ous.push(...page.OrganizationalUnits ?? []);
      return ous;
    },
    async listOuAccounts(ParentId) {
      const ids: string[] = [];
      for await (const page of paginateListAccountsForParent({ client: orgs }, { ParentId })) ids.push(...(page.Accounts ?? []).map((a) => a.Id ?? 'unknown'));
      return ids;
    },
  };
}

function requireStack(stack: OwnedStackSnapshot | null, name: string, account: string, b: ImportBinding, tag: string): OwnedStackSnapshot {
  if (!stack || stack.stackName !== name || stack.tags[tag] !== b.installationId ||
      (tag === IMPORT_INSTALLATION_TAG && stack.tags['org-forge:installation'] !== undefined) ||
      !stack.stackId.startsWith(`arn:aws:cloudformation:${b.homeRegion}:${account}:stack/${name}/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stack.status)) throw new Error('unexpected native stack ownership or status');
  return stack;
}

async function describeImportStack(cfn: CloudFormationClient, name: string) {
  try { return (await cfn.send(new DescribeStacksCommand({ StackName: name }))).Stacks?.[0]; }
  catch (error) {
    if (!(error instanceof Error) || error.name !== 'ValidationError' || !/does not exist/i.test(error.message)) throw error;
    return undefined;
  }
}

async function readAppliedImportStack(cfn: CloudFormationClient, name: string): Promise<OwnedStackSnapshot | null> {
  const summary = await describeImportStack(cfn, name);
  if (!summary || summary.StackStatus === 'REVIEW_IN_PROGRESS') return null;
  if (!summary.StackId) throw new Error('missing import stack coordinates');
  return createInventoryReader(cfn).readStack(summary.StackId);
}

async function deployOwnedImport(cfn: CloudFormationClient, options: { name: string; accountId: string; binding: ImportBinding;
  template: CfnTemplate; expected: OwnedStackSnapshot | null; receipt?: ImportReceipt }): Promise<OwnedStackSnapshot> {
  const { name, accountId, binding, template, expected, receipt } = options;
  const reader = createInventoryReader(cfn);
  const summary = await describeImportStack(cfn, name);
  const pending = summary?.StackStatus === 'REVIEW_IN_PROGRESS' ? summary.StackId : undefined;
  if (summary && (!summary.StackId || summary.RoleARN)) throw new Error('missing import stack coordinates or unexpected execution role');
  const live = !summary || pending ? null : await reader.readStack(summary.StackId!);
  if (live) requireStack(live, name, accountId, binding, IMPORT_INSTALLATION_TAG);
  if (live?.stackId !== expected?.stackId || (live && expected && templateFingerprint(live.template) !== templateFingerprint(expected.template))) {
    throw new Error('import stack changed concurrently: serialize writers and retry');
  }
  const templateBody = JSON.stringify(template);
  const tags = { [IMPORT_INSTALLATION_TAG]: binding.installationId,
    ...(receipt ? { 'org-forge:import-key': receipt.key, 'org-forge:import-account': receipt.accountId } : {}) };
  if (Buffer.byteLength(templateBody) > 51_200) throw new Error('import template capacity limit exceeded');
  if (!live) {
    await createImportStack(cfn, { stackName: name, accountId, region: binding.homeRegion, pendingStackId: pending, template, tags },
      (state, params) => waitForCloudFormation(cfn, state, params));
  } else if (templateFingerprint(template) !== templateFingerprint(live.template)) {
    const stackName = live.stackId;
    const status = await createReadyChangeSet({ describeStacks: async () => { throw new Error('unexpected read'); },
      createChangeSet: (p) => cfn.send(new CreateChangeSetCommand(p as never)),
      executeChangeSet: (p) => cfn.send(new ExecuteChangeSetCommand(p as never)),
      waitFor: (state, params) => waitForCloudFormation(cfn, state, params),
    }, { stackName, templateBody, changeSetType: 'UPDATE', tags });
    if (status === 'created') await waitForCloudFormation(cfn, 'StackUpdateComplete', { StackName: stackName });
  }
  const applied = requireStack(await reader.readStack(name), name, accountId, binding, IMPORT_INSTALLATION_TAG);
  if ((expected && applied.stackId !== expected.stackId) || templateFingerprint(applied.template) !== templateFingerprint(template) ||
      (receipt && (applied.tags['org-forge:import-key'] !== receipt.key || applied.tags['org-forge:import-account'] !== receipt.accountId))) {
    throw new Error('native import stack write did not verify');
  }
  return applied;
}

function verifyCoordinates(stack: OwnedStackSnapshot, receipt: ImportReceipt, expectedId?: string) {
  if ((expectedId && expectedId !== stack.stackId) || stack.tags['org-forge:import-key'] !== receipt.key ||
      stack.tags['org-forge:import-account'] !== receipt.accountId) throw new Error('foreign import resource stack');
}

function assignmentResource(a: ImportAssignment) {
  return { Type: 'AWS::SSO::Assignment', Properties: { InstanceArn: a.instanceArn, PermissionSetArn: a.permissionSetArn,
    PrincipalId: a.groupId, PrincipalType: 'GROUP', TargetId: a.accountId, TargetType: 'AWS_ACCOUNT' } };
}
function assignmentId(a: ImportAssignment) { return accessId('ImportAssignment', [a.instanceArn, a.permissionSetArn, a.groupId, a.accountId]); }

function previouslyOwnedAssignments(stack: OwnedStackSnapshot, accountId: string): ImportAssignment[] {
  const inactive = stack.template.Conditions !== undefined;
  if (inactive && !isDeepStrictEqual(stack.template.Conditions, { ImportAccessActive: { 'Fn::Equals': ['disabled', 'enabled'] } })) {
    throw new Error('unexpected import assignment condition');
  }
  return Object.entries(stack.template.Resources).flatMap(([id, resource]) => {
    const p = resource.Properties;
    if (!p || typeof p.InstanceArn !== 'string' || typeof p.PermissionSetArn !== 'string' || typeof p.PrincipalId !== 'string') throw new Error('invalid assignment ownership');
    const a = { instanceArn: p.InstanceArn, permissionSetArn: p.PermissionSetArn, groupId: p.PrincipalId, accountId };
    const model = { ...assignmentResource(a), ...(inactive ? { Condition: 'ImportAccessActive' } : {}) };
    if (id !== assignmentId(a) || !isDeepStrictEqual(resource, model) || (!inactive && !stack.physicalIds[id])) throw new Error('unverified prior assignment');
    return inactive ? [] : [a];
  });
}

async function liveAssignment(sso: SSOAdminClient, a: ImportAssignment) {
  for await (const page of paginateListAccountAssignments({ client: sso }, { AccountId: a.accountId, InstanceArn: a.instanceArn, PermissionSetArn: a.permissionSetArn })) {
    if (page.AccountAssignments?.some((assignment) => assignment.AccountId === a.accountId && assignment.PermissionSetArn === a.permissionSetArn &&
      assignment.PrincipalType === 'GROUP' && assignment.PrincipalId === a.groupId)) return true;
  }
  return false;
}

interface AdapterInput {
  binding: ImportBinding; inventory: InventorySnapshot; rootId: string; cfn: CloudFormationClient; orgs: OrganizationsClient;
  orgInfraCfn: CloudFormationClient; sso: SSOAdminClient;
  member(roleArn: string): { cfn: CloudFormationClient; credentials: AwsCredentialIdentityProvider };
  setup(candidate: EligibleImport): Promise<string>;
  baselineTemplate?(receipt: ImportReceipt): CfnTemplate;
}

export function createImportAwsAdapter(input: AdapterInput): ImportReconcileDeps {
  const { binding: b, rootId, inventory, cfn, orgs, sso } = input;
  if (inventory.stacks[ROOT_INVENTORY_STACK]?.outputs.RootId !== rootId || inventory.manifest.installation.installationId !== b.installationId ||
      inventory.accounts['foundation/org-infra']?.accountId !== b.orgInfraAccountId) throw new Error('import inventory binding mismatch');
  const read = (name: string) => readAppliedImportStack(cfn, name);
  const reservedIds = new Set([...Object.values(inventory.accounts).flatMap((a) => a.accountId ? [a.accountId] : []), ...Object.keys(inventory.manifest.retirements ?? {})]);
  const organizations = importOrganizationsReaders(orgs);
  const placement: ImportPlacementDeps = {
    ...organizations,
    async readReceipt(key) { const stack = await read(importOuStackName(key)); return stack ? parseImportReceipt(stack, b, rootId) : undefined; },
    async persistReceipt(root, next, previous) {
      if (root !== rootId) throw new Error('unexpected import root');
      const name = importOuStackName(next.key);
      const expected = await read(name);
      if (expected) {
        const old = parseImportReceipt(expected, b, rootId);
        if (!isDeepStrictEqual(old, previous)) throw new Error('unexpected import journal change');
        assertReceiptTransition(old, next);
      } else if (previous) throw new Error('import journal disappeared');
      const applied = await deployOwnedImport(cfn, { name, accountId: b.managementAccountId, binding: b,
        template: renderImportOuTemplate(rootId, next), expected });
      return parseImportReceipt(applied, b, rootId);
    },
    async moveAccount(AccountId, SourceParentId, DestinationParentId) { await orgs.send(new MoveAccountCommand({ AccountId, SourceParentId, DestinationParentId })); },
  };
  const qualify = async (declaration: EligibleImport['declaration']) => {
    const receipts = [];
    for await (const page of paginateListStacks({ client: cfn }, {})) {
      for (const stack of page.StackSummaries ?? []) {
        if (['DELETE_COMPLETE', 'REVIEW_IN_PROGRESS'].includes(stack.StackStatus ?? '') || !stack.StackName?.startsWith('OrgForgeImportOu-')) continue;
        const evidence = await describeImportStack(cfn, stack.StackId ?? stack.StackName);
        if (!evidence || evidence.StackStatus === 'REVIEW_IN_PROGRESS') throw new Error('import inventory changed concurrently');
        if (stack.StackName !== importOuStackName(declaration.key) && !evidence.Tags?.some((tag) =>
          tag.Key === IMPORT_INSTALLATION_TAG && tag.Value === b.installationId)) continue;
        const snapshot = await createInventoryReader(cfn).readStack(evidence.StackId ?? stack.StackName);
        if (!snapshot) throw new Error('import inventory changed concurrently');
        if (snapshot.tags[IMPORT_INSTALLATION_TAG] === b.installationId || stack.StackName === importOuStackName(declaration.key)) receipts.push(parseImportReceipt(snapshot, b, rootId));
      }
    }
    return qualifyImport(organizations, { declaration, binding: b, rootId, receipts, reservedIds });
  };
  const revalidate = async (eligible: EligibleImport, receipt: ImportReceipt) => {
    const current = await placement.readReceipt(receipt.key);
    if (!current || current.ouId !== receipt.ouId || current.phase === 'registered') throw new Error('verified import placement is missing');
    await qualifyImport(organizations, { ...eligible, receipts: [current] });
  };
  const checkpoints = (initial: ImportReceipt) => {
    let previous = initial;
    return { persist: async (next: ImportReceipt) => (previous = await placement.persistReceipt(rootId, next, previous)),
      current: () => previous };
  };
  return {
    qualify,
    setup: input.setup,
    place: (eligible) => ensureImportPlacement(placement, eligible),
    async instance(eligible, receipt, stackSetId) {
      const journal = checkpoints(receipt);
      const proof = await ensureImportInstance({
        ...journal, revalidate: () => revalidate(eligible, receipt), operationId: randomUUID,
        sleep: () => delay(4_000 + Math.random() * 2_000),
        create: async (params) => (await cfn.send(new CreateStackInstancesCommand(params))).OperationId,
        operation: ({ target, operationId }) => notFound(async () => (await cfn.send(new DescribeStackSetOperationCommand({
          StackSetName: target.stackSetId, OperationId: operationId, CallAs: 'SELF' }))).StackSetOperation, 'OperationNotFoundException'),
        async results({ target, operationId }) {
          const results = [];
          for await (const page of paginateListStackSetOperationResults({ client: cfn }, { StackSetName: target.stackSetId, OperationId: operationId, CallAs: 'SELF' })) results.push(...page.Summaries ?? []);
          return results;
        },
        instance: (target) => notFound(async () => (await cfn.send(new DescribeStackInstanceCommand({ StackSetName: target.stackSetId,
          StackInstanceAccount: target.accountId, StackInstanceRegion: target.region, CallAs: 'SELF' }))).StackInstance, 'StackInstanceNotFoundException'),
        async verifyRole({ roleArn, stackId }) {
          const member = input.member(roleArn);
          const options = { credentials: member.credentials, region: b.homeRegion };
          const caller = await new STSClient(options).send(new GetCallerIdentityCommand({}));
          const role = await new IAMClient(options).send(new GetRoleCommand({ RoleName: memberEntryRoleName('imported') }));
          const stack = (await member.cfn.send(new DescribeStacksCommand({ StackName: stackId }))).Stacks?.[0];
          const ownedRoleId = stack?.StackId === stackId && ['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(stack.StackStatus ?? '')
            ? stack.Outputs?.find((output) => output.OutputKey === 'ImportedAccountAccessRoleId')?.OutputValue : undefined;
          const resources = [];
          for await (const page of paginateListStackResources({ client: member.cfn }, { StackName: stackId })) resources.push(...page.StackResourceSummaries ?? []);
          return { account: caller.Account, callerArn: caller.Arn, callerId: caller.UserId, roleArn: role.Role?.Arn, roleId: role.Role?.RoleId, ownedRoleId, resources };
        },
      }, receipt, { stackSetId, accountId: receipt.accountId, ouId: receipt.ouId!, region: b.homeRegion });
      return { proof, receipt: journal.current() };
    },
    async memberAccess(eligible, access) {
      const journal = checkpoints(access.receipt);
      return ensureImportedMemberAccess({ ...journal, revalidate: () => revalidate(eligible, access.receipt),
        async baseline(name, receipt, proof) {
          const member = input.member(proof.roleArn).cfn;
          const old = await readAppliedImportStack(member, name);
          if (old) verifyCoordinates(old, receipt, receipt.baselineStackId);
          else if (receipt.baselineStackId) throw new Error('owned baseline stack is missing');
          const template = input.baselineTemplate?.(receipt) ?? renderBaseline(b, receipt.accountId, name);
          if (old && !Object.entries(old.template.Resources).every(([id, r]) => r.Type === template.Resources[id]?.Type &&
              r.Properties?.RoleName === template.Resources[id]?.Properties?.RoleName)) throw new Error('unexpected import baseline resource');
          const stack = await deployOwnedImport(member, { name, accountId: receipt.accountId, binding: b, template, expected: old, receipt });
          const roleId = Object.entries(template.Resources).find(([, r]) => r.Type === 'AWS::IAM::Role' && r.Properties?.RoleName === 'OrgForgeMemberDeployRole')?.[0];
          if (!roleId || stack.physicalIds[roleId] !== 'OrgForgeMemberDeployRole' ||
              stack.outputs.OrgForgeMemberDeployRoleArn !== `arn:aws:iam::${receipt.accountId}:role/OrgForgeMemberDeployRole`) throw new Error('import baseline role does not match its stack');
          return stack.stackId;
        },
        identities: (includeDiagnostics) => readIdentities(input, includeDiagnostics),
        assignments: async (name, desired, receipt) => {
          const old = await read(name);
          if (old) { requireStack(old, name, b.managementAccountId, b, IMPORT_INSTALLATION_TAG); verifyCoordinates(old, receipt, receipt.assignmentStackId); }
          else if (receipt.assignmentStackId) throw new Error('owned assignment stack is missing');
          if (!old && !desired.length) return undefined;
          const prior = old ? previouslyOwnedAssignments(old, receipt.accountId) : [];
          for (const a of desired) {
            const owned = prior.some((p) => isDeepStrictEqual(p, a));
            if (await liveAssignment(sso, a) !== owned) throw new Error('assignment missing from its stack or already exists outside Org Forge');
          }
          const template = desired.length ? { Resources: Object.fromEntries(desired.map((a) => [assignmentId(a), assignmentResource(a)])) } : {
            Conditions: { ImportAccessActive: { 'Fn::Equals': ['disabled', 'enabled'] } },
            Resources: Object.fromEntries(Object.entries(old!.template.Resources).map(([id, r]) => [id, { ...r, Condition: 'ImportAccessActive' }])),
          };
          const stack = await deployOwnedImport(cfn, { name, accountId: b.managementAccountId, binding: b, template, expected: old, receipt });
          previouslyOwnedAssignments(stack, receipt.accountId);
          for (const a of desired) if (!await liveAssignment(sso, a)) throw new Error('assignment not visible after reconciliation');
          for (const a of prior) if (!desired.some((d) => isDeepStrictEqual(d, a)) && await liveAssignment(sso, a)) throw new Error('removed assignment still visible');
          return stack.stackId;
        },
      }, access);
    },
  };
}

function renderBaseline(binding: ImportBinding, account: string, name: string): CfnTemplate {
  const app = new App({ autoSynth: false, context: { '@aws-cdk/core:versionReporting': false } });
  const stack = new MemberBaselineStack(app, name, { stackName: name, env: { account, region: binding.homeRegion },
    orgInfraAccountId: binding.orgInfraAccountId, initializationMode: 'foundation' });
  return app.synth().getStackArtifact(stack.artifactId).template as CfnTemplate;
}

async function readIdentities(input: AdapterInput, includeDiagnostics: boolean) {
  const b = input.binding;
  const owner = requireStack(input.inventory.stacks[MGMT_OWNERSHIP_STACK] ?? null, MGMT_OWNERSHIP_STACK, b.managementAccountId, b, 'org-forge:installation');
  if (!input.inventory.manifest.targets?.some((t) => t.stackName === DELEGATED_ACCESS_STACK && t.accountId === b.orgInfraAccountId &&
      t.region === b.homeRegion && t.action === 'deploy' && input.inventory.manifest.targetStates?.[t.key]?.state === 'owned')) throw new Error('native group target is not registered');
  const groups = requireStack(await createInventoryReader(input.orgInfraCfn).readStack(DELEGATED_ACCESS_STACK),
    DELEGATED_ACCESS_STACK, b.orgInfraAccountId, b, 'org-forge:installation');
  const instances = [];
  for await (const page of paginateListInstances({ client: input.sso }, {})) instances.push(...page.Instances ?? []);
  if (instances.length !== 1 || !instances[0].InstanceArn || !instances[0].IdentityStoreId) throw new Error('expected a single live Identity Center instance');
  const { InstanceArn: instanceArn, IdentityStoreId: store } = instances[0];
  const values = (stack: OwnedStackSnapshot, specs: { name: string; type: string; match: Record<string, string>; output: string; attr: string; validate: (value: string) => boolean }[]) =>
    Object.fromEntries(specs.map(({ name, type, match, output, attr, validate }) => {
      const entries = Object.entries(stack.template.Resources).filter(([, r]) => r.Type === type && Object.entries(match).every(([k, v]) => r.Properties?.[k] === v));
      const value = stack.outputs[output];
      if (entries.length !== 1 || !stack.physicalIds[entries[0][0]] || !isDeepStrictEqual(stack.template.Outputs?.[output], { Value: { 'Fn::GetAtt': [entries[0][0], attr] } }) || !value || !validate(value)) {
        throw new Error('native identity output does not match its resource');
      }
      return [name, value];
    }));
  const groupIds = values(groups, ['OrgAdmins', ...(includeDiagnostics ? [DIAGNOSTICS_GROUP] : [])].map((name) => ({ name,
    type: 'AWS::IdentityStore::Group', match: { DisplayName: name, IdentityStoreId: store }, output: groupOutputKey(name), attr: 'GroupId', validate: (v) => /^[a-f0-9-]{36,47}$/.test(v) })));
  const permissionSetArns = values(owner, ['OrganizationAdmin', ...(includeDiagnostics ? [DIAGNOSTICS_PERMISSION_SET] : [])].map((name) => ({ name,
    type: 'AWS::SSO::PermissionSet', match: { Name: name, InstanceArn: instanceArn }, output: permissionSetOutputKey(name), attr: 'PermissionSetArn',
    validate: (v) => v.startsWith(`${instanceArn.replace(':instance/', ':permissionSet/')}/`) && /\/ps-[0-9a-f]{16}$/.test(v),
  })));
  return { instanceArn, groupIds, permissionSetArns };
}
