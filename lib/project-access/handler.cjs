'use strict';

const { parseProjectAccessPlan, projectGrants, projectAccessOwnerTag: tag, PROJECT_ACCESS_BINDING_PARAMETER, verifyProjectAccessAliases } = require('./model.cjs');
const { isDeepStrictEqual } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

// Literal imports let the pipeline bundle the locked SDKs, while retaining
// lazy client loading after the protected execution pin has been checked.
function loadRuntimeSdk(id) {
  if (id === '@aws-sdk/client-sso-admin') return require('@aws-sdk/client-sso-admin');
  if (id === '@aws-sdk/client-identitystore') return require('@aws-sdk/client-identitystore');
  if (id === '@aws-sdk/client-ssm') return require('@aws-sdk/client-ssm');
  throw new Error('unexpected project access SDK');
}

const references = 'codecommit:References';
const adminPolicy = 'arn:aws:iam::aws:policy/AdministratorAccess';
const ownAccount = { StringEquals: { 'aws:ResourceAccount': '${aws:PrincipalAccount}' } };
const review = ['GetRepository', 'GetBranch', 'ListBranches', 'GetCommit', 'GetDifferences', 'ListPullRequests', 'GetPullRequest',
  'DescribePullRequestEvents', 'GetCommentsForPullRequest', 'PostCommentForPullRequest', 'PostCommentReply', 'GetPullRequestApprovalStates',
  'EvaluatePullRequestApprovalRules'].map((action) => `codecommit:${action}`);

function desiredPolicy(grant) {
  if (grant.capability.endsWith('-admin')) return { managed: adminPolicy, session: 'PT1H' };
  const statement = (Resource, Action, Condition, Effect = 'Allow') => ({ Effect, Action, Resource, ...(Condition ? { Condition } : {}) });
  const arn = grant.repository?.arn;
  const statements = grant.capability === 'git' ? [
    statement(arn, [...review, 'codecommit:GitPull', 'codecommit:CreatePullRequest', 'codecommit:GitPush']),
    // CodeCommit checks receive-pack once without a ref, then authorizes the actual refs.
    statement(arn, ['codecommit:GitPush'], { 'ForAnyValue:StringNotLike': { [references]: 'refs/heads/feature/*' }, Null: { [references]: 'false' } }, 'Deny'),
  ] : grant.capability === 'merge' ? [
    statement(arn, [...review, 'codecommit:UpdatePullRequestApprovalState']),
    statement(arn, ['codecommit:MergePullRequestBySquash'], {
      'ForAllValues:StringEquals': { [references]: `refs/heads/${grant.repository.deliveryBranch}` }, Null: { [references]: 'false' },
    }),
  ] : [
    // IAM policy variables cannot expand in the account segment of an ARN.
    statement('arn:aws:codepipeline:*:*:orgforge-local-*', ['codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution', 'codepipeline:ListPipelineExecutions', 'codepipeline:ListActionExecutions'], ownAccount),
    statement('arn:aws:logs:*:*:log-group:/orgforge/project-debug/*:log-stream:*', ['logs:GetLogEvents'], ownAccount),
  ];
  return { inline: JSON.stringify({ Version: '2012-10-17', Statement: statements }), session: 'PT1H' };
}

function indexed(items, kind) {
  const result = new Map();
  for (const item of items) {
    if (!item.name || result.has(item.name)) throw new Error(`missing or duplicate ${kind} name`);
    result.set(item.name, item);
  }
  return result;
}

async function reconcileProjectAccess(input, api) {
  const plan = parseProjectAccessPlan(input);
  const result = { revision: plan.revision, checkedProjects: plan.projects.length, createdGroups: 0, createdSets: 0, createdAssignments: 0 };
  const grants = projectGrants(plan);
  if (!grants.length) return result;
  const [groups, sets] = await Promise.all([api.groups(), api.sets()]);
  const groupIndex = indexed(groups, 'group'); const setIndex = indexed(sets, 'permission set');
  verifyProjectAccessAliases(plan.installationId, plan.projects, { groups, sets });
  const projectMarker = (g) => `${plan.installationId}/project/${g.projectKey}/${g.alias}`;
  const groupMarker = (g) => `${projectMarker(g)}/${g.group}`;
  const setMarker = (g) => `${g.repository ? projectMarker(g) : `${plan.installationId}/shared`}/${g.permissionSet}`;
  const assertGroup = (g, group) => {
    if (!group?.id || group.name !== g.group || group.description !== groupMarker(g)) throw new Error(`group ownership mismatch: ${g.group}`);
  };
  const checkSet = async (g, arn) => {
    const current = await api.readSet(arn); const wanted = desiredPolicy(g);
    if (current.arn !== arn || current.name !== g.permissionSet || current.owner !== setMarker(g)) throw new Error(`permission-set ownership mismatch: ${g.permissionSet}`);
    if (current.session !== wanted.session || current.boundary != null || current.customer.length ||
        current.managed.length > (wanted.managed ? 1 : 0) || current.managed.some((item) => item !== wanted.managed) ||
        (current.inline && (!wanted.inline || !isDeepStrictEqual(JSON.parse(current.inline), JSON.parse(wanted.inline))))) {
      throw new Error(`permission-set policy drift: ${g.permissionSet}`);
    }
    return { missing: !!(wanted.inline && !current.inline || wanted.managed && !current.managed.length), wanted };
  };
  const checkedSets = new Set();
  for (const g of grants) {
    const group = groupIndex.get(g.group); const set = setIndex.get(g.permissionSet);
    if (group) assertGroup(g, group);
    if (set && !checkedSets.has(set.arn)) { await checkSet(g, set.arn); checkedSets.add(set.arn); }
  }
  const onlyConflict = (error) => { if (error?.name !== 'ConflictException') throw error; };
  for (const g of grants) {
    let group = groupIndex.get(g.group);
    if (!group) {
      let created;
      try { created = await api.createGroup(g.group, groupMarker(g)); result.createdGroups++; } catch (error) { onlyConflict(error); }
      if (created === '') throw new Error(`create group did not return an ID: ${g.group}`);
      group = created ? await api.readGroup(created) : indexed(await api.groups(g.group), 'group').get(g.group);
      if (created && group?.id !== created) throw new Error(`created group ID disagrees with readback: ${g.group}`);
      assertGroup(g, group); groupIndex.set(g.group, group);
    }
    let set = setIndex.get(g.permissionSet);
    if (!set) {
      let created;
      try { created = await api.createSet(g.permissionSet, setMarker(g), desiredPolicy(g).session); result.createdSets++; } catch (error) { onlyConflict(error); }
      if (created === '') throw new Error(`create permission set did not return an ARN: ${g.permissionSet}`);
      set = created ? { arn: created } : indexed(await api.sets(g.permissionSet), 'permission set').get(g.permissionSet);
      if (!set?.arn) throw new Error(`permission set not visible: ${g.permissionSet}`);
      setIndex.set(g.permissionSet, set);
    }
    const { arn } = set; const { id } = group; const { accountId } = g;
    if (!checkedSets.has(arn) || !set.ready) {
      const { missing, wanted } = await checkSet(g, arn);
      if (missing) {
        if (await api.isProvisioned(arn) || await api.hasPendingCreate(arn)) throw new Error(`cannot change provisioned or pending permission set: ${g.permissionSet}`);
        if (wanted.inline) await api.putInline(arn, wanted.inline);
        if (wanted.managed) await api.attachManaged(arn, wanted.managed);
        if ((await checkSet(g, arn)).missing) throw new Error(`initial policy installation not visible: ${g.permissionSet}`);
      }
      setIndex.set(g.permissionSet, { ...set, ready: true });
    }
    const exists = async () => (await api.listAssignments(arn, accountId)).some((a) =>
      a.PrincipalType === 'GROUP' && a.PrincipalId === id && a.AccountId === accountId && a.PermissionSetArn === arn);
    if (!await exists()) {
      let request;
      try { request = await api.createAssignment(arn, accountId, id); }
      catch (error) { onlyConflict(error); if (!await exists()) throw error; }
      if (request !== undefined) {
        if (!request) throw new Error('assignment create returned no request ID');
        const status = await api.waitForAssignment(request);
        if (status.PrincipalType !== 'GROUP' || status.PrincipalId !== id || status.TargetId !== accountId ||
            status.PermissionSetArn !== arn || status.TargetType !== 'AWS_ACCOUNT') throw new Error('assignment response tuple disagrees');
        if (!await exists()) throw new Error('created assignment tuple not visible in readback');
        result.createdAssignments++;
      } else if (!await exists()) throw new Error('assignment request ID or matching tuple is missing');
    }
    if (!await api.isLatest(arn, accountId)) throw new Error(`latest permission-set provisioning is not verified: ${g.permissionSet}/${accountId}`);
  }
  return result;
}

async function collectPages(read) {
  const items = []; const tokens = new Set(); let token;
  do {
    const page = await read(token);
    if (!Array.isArray(page.items)) throw new Error('incomplete Identity Center list page');
    items.push(...page.items); token = page.next;
    if (token !== undefined && (typeof token !== 'string' || !token.length)) throw new Error('invalid Identity Center pagination token');
    if (token && tokens.has(token)) throw new Error('Identity Center pagination token repeated');
    if (token) tokens.add(token);
  } while (token);
  return items;
}

function createAwsApi(plan, context, loadSdk = loadRuntimeSdk) {
  const adminSdk = loadSdk('@aws-sdk/client-sso-admin');
  const storeSdk = loadSdk('@aws-sdk/client-identitystore');
  const admin = new adminSdk.SSOAdminClient({ region: plan.homeRegion, maxAttempts: 4 });
  const store = new storeSdk.IdentitystoreClient({ region: plan.homeRegion, maxAttempts: 4 });
  const remaining = () => context?.getRemainingTimeInMillis() ?? 60_000;
  const send = (client, Command, input) => {
    if (remaining() < 3_000) throw new Error('project access reconciliation ran out of time');
    return client.send(new Command(input), { abortSignal: AbortSignal.timeout(Math.min(30_000, remaining() - 2_000)) });
  };
  const sso = (command, fields = {}) => send(admin, adminSdk[`${command}Command`], { InstanceArn: plan.instanceArn, ...fields });
  const id = (command, fields = {}) => send(store, storeSdk[`${command}Command`], { IdentityStoreId: plan.identityStoreId, ...fields });
  const collect = (call, list) => collectPages(async (NextToken) => {
    const page = await call(NextToken); return { items: page[list], next: page.NextToken };
  });
  const describe = (arn) => sso('DescribePermissionSet', { PermissionSetArn: arn });
  const owner = async (arn) => (await collect((NextToken) => sso('ListTagsForResource', { ResourceArn: arn, NextToken }), 'Tags')).find((t) => t.Key === tag)?.Value;
  const setSummary = async (arn) => ({ arn, name: (await describe(arn)).PermissionSet?.Name, owner: await owner(arn) });
  const assignmentStatus = async (request) => (await sso('DescribeAccountAssignmentCreationStatus', { AccountAssignmentCreationRequestId: request })).AccountAssignmentCreationStatus;
  const groupSummary = (g) => ({ name: g.DisplayName, id: g.GroupId, description: g.Description });
  return {
    async groups() { return (await collect((NextToken) => id('ListGroups', { NextToken }), 'Groups')).map(groupSummary); },
    async readGroup(GroupId) { return groupSummary(await id('DescribeGroup', { GroupId })); },
    async sets() {
      const arns = await collect((NextToken) => sso('ListPermissionSets', { NextToken }), 'PermissionSets');
      const sets = [];
      for (const arn of arns) sets.push(await setSummary(arn));
      return sets;
    },
    async createGroup(DisplayName, Description) { return (await id('CreateGroup', { DisplayName, Description })).GroupId ?? ''; },
    async createSet(Name, value, SessionDuration) {
      return (await sso('CreatePermissionSet', { Name, SessionDuration, Tags: [{ Key: tag, Value: value }] })).PermissionSet?.PermissionSetArn ?? '';
    },
    async readSet(PermissionSetArn) {
      const [description, marker, inline, managed, customer, boundary] = await Promise.all([
        describe(PermissionSetArn), owner(PermissionSetArn), sso('GetInlinePolicyForPermissionSet', { PermissionSetArn }),
        collect((NextToken) => sso('ListManagedPoliciesInPermissionSet', { PermissionSetArn, NextToken }), 'AttachedManagedPolicies'),
        collect((NextToken) => sso('ListCustomerManagedPolicyReferencesInPermissionSet', { PermissionSetArn, NextToken }), 'CustomerManagedPolicyReferences'),
        sso('GetPermissionsBoundaryForPermissionSet', { PermissionSetArn }).catch((error) => {
          if (error?.name === 'ResourceNotFoundException') return {};
          throw error;
        }),
      ]);
      const item = description.PermissionSet;
      return { arn: item?.PermissionSetArn, name: item?.Name, owner: marker, session: item?.SessionDuration, inline: inline.InlinePolicy,
        managed: managed.map((p) => p.Arn), customer, boundary: boundary.PermissionsBoundary };
    },
    async isProvisioned(PermissionSetArn) {
      return (await collect((NextToken) => sso('ListAccountsForProvisionedPermissionSet', { PermissionSetArn, NextToken }), 'AccountIds')).length > 0;
    },
    async hasPendingCreate(arn) {
      const pending = await collect((NextToken) => sso('ListAccountAssignmentCreationStatus', { Filter: { Status: 'IN_PROGRESS' }, NextToken }), 'AccountAssignmentsCreationStatus');
      for (const item of pending) {
        const status = await assignmentStatus(item.RequestId);
        if (!status?.PermissionSetArn || status.PermissionSetArn === arn) return true;
      }
      return false;
    },
    putInline: (PermissionSetArn, InlinePolicy) => sso('PutInlinePolicyToPermissionSet', { PermissionSetArn, InlinePolicy }),
    attachManaged: (PermissionSetArn, ManagedPolicyArn) => sso('AttachManagedPolicyToPermissionSet', { PermissionSetArn, ManagedPolicyArn }),
    listAssignments: (PermissionSetArn, AccountId) => collect((NextToken) => sso('ListAccountAssignments', { PermissionSetArn, AccountId, NextToken }), 'AccountAssignments'),
    async createAssignment(PermissionSetArn, TargetId, PrincipalId) {
      const response = await sso('CreateAccountAssignment', { PermissionSetArn, TargetId, PrincipalId, TargetType: 'AWS_ACCOUNT', PrincipalType: 'GROUP' });
      return response.AccountAssignmentCreationStatus?.RequestId ?? '';
    },
    async waitForAssignment(request) {
      for (let i = 0; i < 60; i++) {
        const status = await assignmentStatus(request);
        if (status?.RequestId !== request) throw new Error('assignment status request identity mismatch');
        if (status.Status === 'SUCCEEDED') return status;
        if (status.Status !== 'IN_PROGRESS') throw new Error(`assignment was not successful (${status.Status ?? 'unknown'})`);
        if (remaining() < 5_000) break;
        await delay(2_000);
      }
      throw new Error('assignment did not settle within the wait budget; re-run reconciliation after it settles');
    },
    async isLatest(arn, AccountId) {
      return (await collect((NextToken) => sso('ListPermissionSetsProvisionedToAccount', { AccountId, NextToken,
        ProvisioningStatus: 'LATEST_PERMISSION_SET_PROVISIONED' }), 'PermissionSets')).includes(arn);
    },
  };
}

function createProjectAccessHandler(loadSdk = loadRuntimeSdk, readCore = () => process.env.ORG_FORGE_PROJECT_ACCESS_CORE) {
  const coreKeys = ['version', 'installationId', 'managementAccountId', 'orgInfraAccountId', 'homeRegion'];
  const invalid = () => new Error('missing, invalid or mismatched project access execution binding');
  return async (event, context) => {
    const plan = parseProjectAccessPlan(event);
    let core;
    try { core = JSON.parse(readCore()); } catch { throw invalid(); }
    if (!core || typeof core !== 'object' || Array.isArray(core) || Object.keys(core).length !== coreKeys.length ||
        !coreKeys.every((key) => Object.hasOwn(core, key)) || core.version !== 1 || core.installationId !== plan.installationId ||
        core.managementAccountId !== plan.installationId.split(':')[1] || core.homeRegion !== plan.homeRegion ||
        core.managementAccountId === core.orgInfraAccountId || !plan.excludedAccountIds.includes(core.orgInfraAccountId)) {
      throw invalid();
    }
    const { SSMClient, GetParameterCommand } = loadSdk('@aws-sdk/client-ssm');
    const ssm = new SSMClient({ region: core.homeRegion, maxAttempts: 2 });
    const { Parameter: pin } = await ssm.send(new GetParameterCommand({ Name: PROJECT_ACCESS_BINDING_PARAMETER, WithDecryption: false }),
      { abortSignal: AbortSignal.timeout(10_000) });
    if (pin?.Name !== PROJECT_ACCESS_BINDING_PARAMETER || pin.Type !== 'String' || pin.Version !== 1 || typeof pin.Value !== 'string') throw invalid();
    let stored;
    try { stored = JSON.parse(pin.Value); } catch { throw invalid(); }
    const { instanceArn, identityStoreId, sourceAccountId } = plan;
    if (!isDeepStrictEqual(stored, { ...core, instanceArn, identityStoreId, sourceAccountId })) throw invalid();
    return reconcileProjectAccess(plan, createAwsApi(plan, context, loadSdk));
  };
}

module.exports = { collectPages, createAwsApi, reconcileProjectAccess, createProjectAccessHandler, handler: createProjectAccessHandler() };
