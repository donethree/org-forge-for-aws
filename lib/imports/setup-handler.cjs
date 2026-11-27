'use strict';

const { isDeepStrictEqual } = require('node:util');
const setName = 'OrgForgeImportedAccountAccess';
const tagKey = 'org-forge:import-installation';
const capability = 'CAPABILITY_NAMED_IAM';
const identityOwner = 'OrgForgeAccessOwnershipStack';

function makeAssignmentScopeTags(binding, owner, template, instanceArn) {
  if (owner?.StackName !== identityOwner || !owner.StackId?.startsWith(`arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${identityOwner}/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(owner.StackStatus) ||
      !owner.Tags?.some((tag) => tag.Key === 'org-forge:installation' && tag.Value === binding.installationId)) throw new Error('unverified assignment identity owner');
  const instance = /^arn:aws:sso:::instance\/(ssoins-[0-9a-f]{16})$/.exec(instanceArn)?.[1];
  if (!instance) throw new Error('unverified Identity Center instance');
  const tags = [{ Key: 'org-forge:import-sso-instance', Value: instance }];
  for (const [name, key] of [['OrganizationAdmin', 'org-forge:import-sso-admin-set'], ['OrgForgeDiagnostics', 'org-forge:import-sso-debug-set']]) {
    const entries = Object.entries(template.Resources ?? {}).filter(([, r]) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === name);
    if (!entries.length && name === 'OrgForgeDiagnostics') continue;
    if (entries.length !== 1 || entries[0][1].Properties.InstanceArn !== instanceArn) throw new Error('unverified assignment permission set');
    const outputs = Object.entries(template.Outputs ?? {}).filter(([, value]) => isDeepStrictEqual(value.Value, { 'Fn::GetAtt': [entries[0][0], 'PermissionSetArn'] }));
    const values = owner.Outputs?.filter((output) => output.OutputKey === outputs[0]?.[0]) ?? [];
    const match = /^arn:aws:sso:::permissionSet\/(ssoins-[0-9a-f]{16})\/(ps-[0-9a-f]{16})$/.exec(values[0]?.OutputValue);
    if (outputs.length !== 1 || values.length !== 1 || match?.[1] !== instance) throw new Error('unverified assignment permission-set output');
    tags.push({ Key: key, Value: match[2] });
  }
  return tags;
}

function verifyImportStackSet(set, binding, template) {
  let actual;
  try { actual = JSON.parse(set?.TemplateBody); } catch { /* Unrecognized template is not ours. */ }
  const id = set?.StackSetId;
  if (typeof id !== 'string' || !id.startsWith(`${setName}:`) || id.length <= setName.length + 1 ||
      set.StackSetName !== setName || set.Status !== 'ACTIVE' ||
      set.StackSetARN !== `arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stackset/${id}` ||
      set.PermissionModel !== 'SERVICE_MANAGED' || set.AutoDeployment?.Enabled !== false ||
      (set.Parameters?.length ?? 0) !== 0 || !isDeepStrictEqual(set.Capabilities, [capability]) ||
      set.Tags?.filter((tag) => tag.Key === tagKey).length !== 1 || !set.Tags.some((tag) => tag.Key === tagKey && tag.Value === binding.installationId) ||
      !isDeepStrictEqual(actual, template)) throw new Error('fixed import StackSet ownership or definition differs; review in management');
  return id;
}

function makeSetupHandler(deps) {
  const { binding, template } = deps;
  return async (event) => {
    if (!event || Object.keys(event).length !== 1 || typeof event.candidateAccountId !== 'string' ||
        !/^\d{12}$/.test(event.candidateAccountId) || [binding.managementAccountId, binding.orgInfraAccountId].includes(event.candidateAccountId)) {
      throw new Error('invalid setup candidate');
    }
    const org = await deps.organization();
    if (org?.Id !== binding.organizationId || org.MasterAccountId !== binding.managementAccountId || org.FeatureSet !== 'ALL') throw new Error('setup organization binding differs');
    const account = await deps.account(event.candidateAccountId);
    if (account?.Id !== event.candidateAccountId || account.State !== 'ACTIVE' || account.JoinedMethod !== 'INVITED') throw new Error('setup candidate is not an active invited member');
    const status = await deps.access();
    if (status === 'DISABLED') {
      await deps.activate();
      if (await deps.access() !== 'ENABLED') return { status: 'waiting' };
    } else if (status !== 'ENABLED') throw new Error('StackSets trusted access is unavailable');
    let set = await deps.readSet();
    if (!set) {
      await deps.createSet({ StackSetName: setName, PermissionModel: 'SERVICE_MANAGED', CallAs: 'SELF',
        AutoDeployment: { Enabled: false }, TemplateBody: JSON.stringify(template), Capabilities: [capability],
        Tags: [{ Key: tagKey, Value: binding.installationId }] });
      set = await deps.readSet();
    }
    if (!set) return { status: 'waiting' };
    const stackSetId = verifyImportStackSet(set, binding, template);
    await deps.bindAssignmentScope?.();
    return { status: 'ready', stackSetId };
  };
}

exports.verifyImportStackSet = verifyImportStackSet;
exports.makeSetupHandler = makeSetupHandler;
exports.makeAssignmentScopeTags = makeAssignmentScopeTags;
exports.handler = async (event) => {
  const cfn = require('@aws-sdk/client-cloudformation');
  const orgs = require('@aws-sdk/client-organizations');
  const binding = JSON.parse(process.env.IMPORT_BINDING);
  const cf = new cfn.CloudFormationClient({ region: binding.homeRegion });
  const org = new orgs.OrganizationsClient({ region: 'us-east-1' });
  return makeSetupHandler({ binding, template: JSON.parse(process.env.IMPORT_ROLE_TEMPLATE),
    organization: async () => (await org.send(new orgs.DescribeOrganizationCommand({}))).Organization,
    account: async (AccountId) => (await org.send(new orgs.DescribeAccountCommand({ AccountId }))).Account,
    access: async () => (await cf.send(new cfn.DescribeOrganizationsAccessCommand({ CallAs: 'SELF' }))).Status,
    activate: async () => { await cf.send(new cfn.ActivateOrganizationsAccessCommand({})); },
    readSet: async () => {
      try { return (await cf.send(new cfn.DescribeStackSetCommand({ StackSetName: setName, CallAs: 'SELF' }))).StackSet; }
      catch (error) { if (error?.name !== 'StackSetNotFoundException') throw error; return undefined; }
    },
    createSet: async (input) => { await cf.send(new cfn.CreateStackSetCommand(input)); },
    bindAssignmentScope: async () => {
      let owner;
      try { owner = (await cf.send(new cfn.DescribeStacksCommand({ StackName: identityOwner }))).Stacks?.[0]; }
      catch (error) { if (error?.name === 'ValidationError' && /does not exist/i.test(error.message)) return; throw error; }
      if (!owner?.StackId) throw new Error('unverified assignment identity owner');
      const sso = require('@aws-sdk/client-sso-admin');
      const idc = new sso.SSOAdminClient({ region: binding.homeRegion });
      const [definition, available] = await Promise.all([
        cf.send(new cfn.GetTemplateCommand({ StackName: owner.StackId, TemplateStage: 'Original' })),
        idc.send(new sso.ListInstancesCommand({})),
      ]);
      if (available.NextToken || available.Instances?.length !== 1) throw new Error('expected one native Identity Center instance');
      const tags = makeAssignmentScopeTags(binding, owner, JSON.parse(definition.TemplateBody), available.Instances[0].InstanceArn);
      const iam = require('@aws-sdk/client-iam');
      await new iam.IAMClient({ region: binding.homeRegion }).send(new iam.TagRoleCommand({ RoleName: 'OrgForgeImportDeploymentRole', Tags: tags }));
    },
  })(event);
};
