import { expect, test } from 'vitest';
import type { ResourceChange } from '@aws-sdk/client-cloudformation';
import { createReadyChangeSet } from '../lib/bootstrap/change-sets.js';
import { runApprovedBridgeCutover, type BridgeCutoverApproval, type BridgeCutoverDeps } from '../lib/project-access/bridge-cutover.js';
import { manifestTemplate, templateFingerprint } from '../lib/inventory/manifest.js';
import { ROOT_INVENTORY_STACK, type CfnTemplate, type InventoryManifest, type OwnedStackSnapshot } from '../lib/inventory/types.js';
import type { DeploymentTarget } from '../lib/pipeline/deployment-target.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { retireAccount } from '../lib/lifecycle/retire-account.js';

const revision = 'a'.repeat(40);
const roleId = (letter: string) => `AROA${letter.repeat(17)}`;
const roleArn = (account: string, name: string) => `arn:aws:iam::${account}:role/${name}`;
const assume = (account: string, name: string) => ({ Effect: 'Allow', Action: 'sts:AssumeRole',
  Principal: { AWS: `arn:aws:iam::${account}:root` }, Condition: { ArnEquals: { 'aws:PrincipalArn': roleArn(account, name) } } });
const trust = (Statement: unknown[]) => ({ Version: '2012-10-17', Statement });

const previewChange = (LogicalResourceId: string, PhysicalResourceId: string, name = 'AssumeRolePolicyDocument', ResourceType = 'AWS::IAM::Role'): ResourceChange => ({
  Action: 'Modify', ResourceType, LogicalResourceId, PhysicalResourceId, Replacement: 'False', Scope: ['Properties'],
  Details: [{ ChangeSource: 'DirectModification', Evaluation: 'Static', Target: {
    Attribute: 'Properties', Name: name, RequiresRecreation: 'Never', Path: `/Properties/${name}`, AttributeChangeType: 'Modify',
  } }],
});

function fixture(reviewPageTwo?: (wave: 'source' | 'member', change: ResourceChange) => ResourceChange | null) {
  const { context } = deliveryFixture();
  const inventory = context.inventory;
  const { installationId, homeRegion: region } = inventory.manifest.installation;
  const projectKey = 'payments'; const sourceAccount = '333333333333'; const member = '666666666666';
  const names = deliveryNames(installationId, projectKey);
  const authorArn = roleArn(sourceAccount, names.authorRoleName);
  const deploymentArn = roleArn(sourceAccount, names.sourceDeploymentRoleName);
  const bridgeArn = roleArn(member, names.authorBridgeRoleName);
  const target = (accountId: string, stackName: string, purpose: DeploymentTarget['purpose']): DeploymentTarget => ({
    key: `member/${accountId}/${region}/${stackName}`, accountId, kind: 'member', region, stackName, projectKey, purpose, action: 'deploy', updateOwner: 'foundation',
  });
  const source = target(sourceAccount, names.foundationStackName, 'project-foundation');
  const bridge = target(member, `${names.stackPrefix}AuthorBridge`, 'author-bridge');
  inventory.manifest.targets = [source, bridge];
  inventory.manifest.targetStates = { [source.key]: { state: 'owned' }, [bridge.key]: { state: 'owned' } };
  const root = inventory.stacks[ROOT_INVENTORY_STACK];
  root.template.Metadata = { ...root.template.Metadata, OrgForgeInventory: structuredClone(inventory.manifest) };
  root.template = manifestTemplate(root.template, inventory.manifest);

  const resource = (RoleName: string, AssumeRolePolicyDocument: unknown) => ({ Type: 'AWS::IAM::Role', DeletionPolicy: 'Retain', Properties: { RoleName, AssumeRolePolicyDocument } });
  const platform = assume(sourceAccount, 'OrganizationAccountAccessRole');
  const sso = { Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { AWS: `arn:aws:iam::${sourceAccount}:root` },
    Condition: { ArnLike: { 'aws:PrincipalArn': [
      `arn:aws:iam::${sourceAccount}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_OrganizationAdmin_*`,
      `arn:aws:iam::${sourceAccount}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_OrganizationAdmin_*`,
    ] } } };
  const kept = assume('777777777777', names.authorBridgeRoleName);
  const retired = assume(member, names.authorBridgeRoleName);
  const sourceTemplate = (document: unknown): CfnTemplate => ({ Resources: {
    Author: resource(names.authorRoleName, document), Deployment: resource(names.sourceDeploymentRoleName, document),
    Unrelated: { Type: 'AWS::IAM::ManagedPolicy', Properties: { Description: 'Preserve exactly' } },
  } });
  const memberTemplate = (document: unknown, policy: unknown): CfnTemplate => ({ Resources: {
    Bridge: resource(names.authorBridgeRoleName, document),
    BridgePolicy: { Type: 'AWS::IAM::Policy', Properties: { PolicyName: 'BridgePolicy', Roles: [{ Ref: 'Bridge' }], PolicyDocument: policy } },
  } });
  const sourceBefore = sourceTemplate(trust([platform, sso, retired, kept]));
  const sourceAfter = sourceTemplate(trust([platform, sso, kept]));
  const memberBefore = memberTemplate(trust([assume(member, 'OrganizationAccountAccessRole')]),
    trust([{ Effect: 'Allow', Action: 'sts:AssumeRole', Resource: [authorArn, deploymentArn] }]));
  const memberAfter = memberTemplate(trust([{ Effect: 'Deny', Action: 'sts:AssumeRole', Principal: { AWS: '*' } }]),
    trust([{ Effect: 'Deny', Action: '*', Resource: '*' }]));
  const native = (t: DeploymentTarget, template: CfnTemplate, physicalIds: Record<string, string>): OwnedStackSnapshot => ({
    stackName: t.stackName, stackId: `arn:aws:cloudformation:${t.region}:${t.accountId}:stack/${t.stackName}/original`,
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': installationId, 'org-forge:project': projectKey }, template, physicalIds, outputs: {},
  });
  const sourceStack = native(source, sourceBefore, { Author: names.authorRoleName, Deployment: names.sourceDeploymentRoleName });
  const memberStack = native(bridge, memberBefore, { Bridge: names.authorBridgeRoleName, BridgePolicy: 'native-bridge-policy-id' });
  const approval: BridgeCutoverApproval = { revision, installationId, projectKey, accountId: member,
    source: { stackId: sourceStack.stackId, before: templateFingerprint(sourceBefore), after: templateFingerprint(sourceAfter), authorRoleId: roleId('A'), deploymentRoleId: roleId('B') },
    member: { stackId: memberStack.stackId, before: templateFingerprint(memberBefore), after: templateFingerprint(memberAfter), roleId: roleId('C') },
  };
  const events: string[] = [];
  let omitDeployment = false; let oldDeployment = false; let memberFails = false; let memberTrustDrifts = false;
  let continuity: Awaited<ReturnType<BridgeCutoverDeps['verifyContinuity']>> = 'replacement-verified';
  const checkpoints: string[] = [];
  const deps: BridgeCutoverDeps = {
    async loadInventory() { return structuredClone(inventory); },
    async persistInventory(next: InventoryManifest, expected: string) {
      expect(expected).toBe(templateFingerprint(root.template));
      checkpoints.push(templateFingerprint(memberStack.template));
      root.template = manifestTemplate(root.template, next);
      inventory.manifest = structuredClone(next);
    },
    async readStack(t) {
      if (t.key === source.key) return structuredClone(sourceStack);
      if (t.key === bridge.key) return structuredClone(memberStack);
      throw new Error('unexpected native stack read');
    },
    async readRole(arn) {
      const after = templateFingerprint(sourceStack.template) === approval.source.after;
      if (arn === bridgeArn) return { arn, roleId: roleId('C'), trust: memberTrustDrifts && events.includes('member:deactivate')
        ? memberBefore.Resources.Bridge.Properties!.AssumeRolePolicyDocument : memberStack.template.Resources.Bridge.Properties!.AssumeRolePolicyDocument };
      if (arn === authorArn) {
        if (after) events.push('source:readback:Author');
        return { arn, roleId: roleId('A'), trust: sourceStack.template.Resources.Author.Properties!.AssumeRolePolicyDocument };
      }
      if (arn !== deploymentArn) throw new Error('unexpected role read');
      if (after) events.push('source:readback:SourceDeploy');
      if (after && omitDeployment) return null;
      return { arn, roleId: roleId('B'), trust: after && oldDeployment ? sourceBefore.Resources.Deployment.Properties!.AssumeRolePolicyDocument
        : sourceStack.template.Resources.Deployment.Properties!.AssumeRolePolicyDocument };
    },
    async verifyContinuity(request) {
      expect(request).toMatchObject({ installationId, revision, projectKey, accountId: member, bridgeArn, authorArn, deploymentArn });
      events.push('verify-continuity'); return continuity;
    },
    async updateStack(update) {
      const isSource = update.target.key === source.key;
      const stack = isSource ? sourceStack : update.target.key === bridge.key ? memberStack : undefined;
      if (!stack) throw new Error('unexpected stack update');
      expect(update.expectedStackId).toBe(stack.stackId);
      expect(update.expectedBefore).toBe(templateFingerprint(stack.template));
      if (reviewPageTwo) {
        const changeId = `${stack.stackId.split(':stack/')[0]}:changeSet/bridge-change/native-id`;
        const first = isSource ? previewChange('Author', names.authorRoleName) : previewChange('Bridge', names.authorBridgeRoleName);
        const second = isSource ? previewChange('Deployment', names.sourceDeploymentRoleName)
          : previewChange('BridgePolicy', 'native-bridge-policy-id', 'PolicyDocument', 'AWS::IAM::Policy');
        await createReadyChangeSet({
          async createChangeSet() { return { Id: changeId }; }, async describeStacks() { return {}; }, async waitFor() {},
          async describeChangeSet({ NextToken, ChangeSetName }) {
            expect(ChangeSetName).toBe(changeId);
            const item = NextToken ? reviewPageTwo(isSource ? 'source' : 'member', second) : first;
            return { StackId: stack.stackId, ChangeSetId: changeId, Status: 'CREATE_COMPLETE', ExecutionStatus: 'AVAILABLE',
              Changes: item ? [{ Type: 'Resource', ResourceChange: item }] : [], NextToken: NextToken ? undefined : 'page-two' };
          },
          async executeChangeSet(params) { expect(params).toEqual({ StackName: stack.stackId, ChangeSetName: changeId }); },
        }, { stackName: stack.stackId, changeSetType: 'UPDATE', templateBody: JSON.stringify(update.template), guard: update.guard });
      }
      events.push(isSource ? 'source:update' : 'member:deactivate');
      if (!isSource && memberFails) throw new Error('member interruption');
      stack.template = structuredClone(update.template);
    },
  };
  return { run: (commit = revision) => runApprovedBridgeCutover({ inventory, revision: commit, approval }, deps), deps, events, approval,
    sourceAfter, memberAfter, sourceStack, memberStack, bridge, inventory, root, checkpoints,
    markLegacyDormant() {
      memberStack.template = structuredClone(memberAfter);
      inventory.manifest.targets = [source, { ...bridge, action: 'deactivate' }];
      root.template = manifestTemplate(root.template, inventory.manifest);
    },
    omitDeployment() { omitDeployment = true; }, oldDeployment() { oldDeployment = true; },
    memberFails(fail: boolean) { memberFails = fail; }, setContinuity(result: typeof continuity) { continuity = result; },
    memberTrustDrifts() { memberTrustDrifts = true; },
  };
}

function retirement(f: ReturnType<typeof fixture>) {
  return retireAccount({
    loadInventory: f.deps.loadInventory, persistInventory: f.deps.persistInventory,
    readTarget: f.deps.readStack, readRole: f.deps.readRole,
    async getCallerAccountId() { return '111111111111'; }, async getOrganizationId() { return 'o-example'; },
    async listAccountIds() { return ['666666666666']; }, async describeAccount() { return { status: 'ACTIVE' }; },
    async verifySettledAccess() {}, async closeAccount() { f.events.push('close-account'); },
  }, { inventory: f.inventory, accountId: '666666666666', confirmation: '666666666666', activeAccountIds: [],
    decommissioned: true, accessWritersStopped: true });
}

test('a dormant legacy bridge record cannot authorize a new closure while source still trusts the bridge', async () => {
  const f = fixture(); f.markLegacyDormant();
  await expect(retirement(f)).rejects.toThrow(/source.*bridge/i);
  expect(f.events).not.toContain('close-account');
  expect(f.inventory.manifest.retirements).toBeUndefined();
});

test('a source stack that looks clean still blocks closure on stale SourceDeploy IAM trust', async () => {
  const f = fixture(); f.markLegacyDormant(); f.oldDeployment();
  f.sourceStack.template = structuredClone(f.sourceAfter);
  await expect(retirement(f)).rejects.toThrow(/source.*bridge/i);
  expect(f.events).toContain('source:readback:SourceDeploy');
  expect(f.events).not.toContain('close-account');
});

test('separately approved source-only recovery never touches the dormant member and enables retirement after fresh source reads', async () => {
  const f = fixture(); f.markLegacyDormant();
  await expect(f.run()).rejects.toThrow(/source-first/);
  f.approval.mode = 'source-only-recovery';
  await f.run();
  expect(f.events).toEqual(['verify-continuity', 'source:update', 'source:readback:Author', 'source:readback:SourceDeploy']);
  f.events.length = 0;
  await expect(retirement(f)).resolves.toBe('closure-requested');
  expect(f.events).toEqual(['source:readback:Author', 'source:readback:SourceDeploy', 'close-account']);
});

test('source-only recovery never writes when the member is not already dormant', async () => {
  const f = fixture(); f.approval.mode = 'source-only-recovery';
  await expect(f.run()).rejects.toThrow(/already.*deactivated/);
  expect(f.events).toEqual([]);
});

test('the approved bridge loses both source trust paths before member deactivation', async () => {
  const f = fixture(); const result = await f.run();
  expect(f.events).toEqual(['verify-continuity', 'source:update', 'source:readback:Author', 'source:readback:SourceDeploy', 'member:deactivate']);
  expect(f.sourceStack.template).toEqual(f.sourceAfter);
  expect(f.memberStack.template).toEqual(f.memberAfter);
  expect(result).toEqual({ target: { ...f.bridge, action: 'deactivate' }, stackId: f.memberStack.stackId, templateFingerprint: f.approval.member.after });
});

test('source and member execute only the pinned change sets with their exact in-place IAM changes across pages', async () => {
  const f = fixture((_wave, change) => change);
  await f.run();
  expect(f.events).toEqual(['verify-continuity', 'source:update', 'source:readback:Author', 'source:readback:SourceDeploy', 'member:deactivate']);
});

const unsafePreviews: [string, (change: ResourceChange) => ResourceChange | null][] = [
  ['missing role change', () => null],
  ['unapproved role', (change) => ({ ...change, LogicalResourceId: 'Unrelated' })],
  ['different physical role', (change) => ({ ...change, PhysicalResourceId: 'RecreatedRole' })],
  ['conditional replacement', (change) => ({ ...change, Replacement: 'Conditional' })],
  ['adding a resource', (change) => ({ ...change, Action: 'Add' })],
  ['removing a resource', (change) => ({ ...change, Action: 'Remove' })],
  ['changing the role policy attachment', (change) => previewChange(change.LogicalResourceId!, change.PhysicalResourceId!, 'ManagedPolicyArns')],
  ['ambiguous change source', (change) => ({ ...change, Details: [{ ...change.Details![0], Evaluation: 'Dynamic' }] })],
];

test.each(unsafePreviews)('blocks source and member writes when the later source page reports %s', async (_label, modify) => {
  const f = fixture((wave, change) => wave === 'source' ? modify(change) : change);
  await expect(f.run()).rejects.toThrow(/bridge cutover change set/);
  expect(f.events).toEqual(['verify-continuity']);
});

test('an unrelated property on the bridge policy stops the member wave after source readback', async () => {
  const f = fixture((wave, change) => wave === 'member' ? previewChange('BridgePolicy', 'native-bridge-policy-id', 'Roles', 'AWS::IAM::Policy') : change);
  await expect(f.run()).rejects.toThrow(/bridge cutover change set/);
  expect(f.events).toEqual(['verify-continuity', 'source:update', 'source:readback:Author', 'source:readback:SourceDeploy']);
});

test.each(['omitDeployment', 'oldDeployment'] as const)('source update without matching live IAM readback (%s) never deactivates the member', async (failure) => {
  const f = fixture(); f[failure]();
  await expect(f.run()).rejects.toThrow(/role|trust/);
  expect(f.events).toContain('source:update');
  expect(f.events).not.toContain('member:deactivate');
});

test('unknown dependencies or an unverified replacement means no trust mutation', async () => {
  const f = fixture(); f.setContinuity('unverified');
  await expect(f.run()).rejects.toThrow(/continuity|replacement/);
  expect(f.events).toEqual(['verify-continuity']);
});

test('approval from a different revision does not authorize any writes', async () => {
  const f = fixture();
  await expect(f.run('b'.repeat(40))).rejects.toThrow(/revision/);
  expect(f.events).toEqual([]);
});

test('an approval fingerprint does not make unknown source trust semantics acceptable', async () => {
  const f = fixture();
  const document = f.sourceStack.template.Resources.Author.Properties!.AssumeRolePolicyDocument as ReturnType<typeof trust>;
  document.Statement.push({ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: '*' });
  f.approval.source.before = templateFingerprint(f.sourceStack.template);
  await expect(f.run()).rejects.toThrow(/trust/);
  expect(f.events).not.toContain('source:update');
});

test('a recreated source role with the same ARN cannot satisfy the reviewed role ID', async () => {
  const f = fixture(); f.approval.source.authorRoleId = roleId('R');
  await expect(f.run()).rejects.toThrow(/role identity/);
  expect(f.events).not.toContain('source:update');
});

test('a native account not verified active cannot authorize bridge cutover', async () => {
  const f = fixture(); delete f.inventory.accountStates![f.approval.accountId];
  await expect(f.run()).rejects.toThrow(/account/);
  expect(f.events).toEqual([]);
});

test('member deactivation cannot touch an attached policy shared with a different role', async () => {
  const f = fixture();
  f.memberStack.template.Resources.BridgePolicy.Properties!.Roles = [{ Ref: 'Bridge' }, 'UnrelatedRole'];
  f.memberAfter.Resources.BridgePolicy.Properties!.Roles = [{ Ref: 'Bridge' }, 'UnrelatedRole'];
  f.approval.member.before = templateFingerprint(f.memberStack.template);
  f.approval.member.after = templateFingerprint(f.memberAfter);
  await expect(f.run()).rejects.toThrow(/bridge policy/);
  expect(f.events).toEqual([]);
});

test('an already deactivated member with active source trust is not treated as a successful retry', async () => {
  const f = fixture(); f.memberStack.template = structuredClone(f.memberAfter);
  await expect(f.run()).rejects.toThrow(/order/);
  expect(f.events).toEqual([]);
});

test('a stack update without matching member IAM trust returns no retirement evidence', async () => {
  const f = fixture(); f.memberTrustDrifts();
  await expect(f.run()).rejects.toThrow(/trust/);
  expect(f.events).toContain('member:deactivate');
  expect(f.checkpoints).toEqual([]);
});

test('only the verified member deactivation is journaled, and a retry does not repeat the checkpoint', async () => {
  const f = fixture();
  const unaffected = structuredClone(f.inventory.manifest.targets![0]);
  await f.run();
  expect(f.checkpoints).toEqual([f.approval.member.after]);
  expect(f.inventory.manifest.targets).toEqual([unaffected, { ...f.bridge, action: 'deactivate' }]);
  expect(f.inventory.manifest.targetStates![f.bridge.key]).toEqual({ state: 'owned' });
  await f.run();
  expect(f.checkpoints).toHaveLength(1);
});

test('a changed root during the cutover is not overwritten by the deactivation checkpoint', async () => {
  const f = fixture(); const apply = f.deps.updateStack;
  f.deps.updateStack = async (input) => {
    await apply(input);
    if (input.target.key === f.bridge.key) f.root.template.Description = 'Concurrent root change';
  };
  await expect(f.run()).rejects.toThrow(/inventory.*changed/);
  expect(f.checkpoints).toEqual([]);
  expect(f.root.template.Description).toBe('Concurrent root change');
});

test('a missing checkpoint readback fails; retry can journal verified deactivation without rewriting IAM', async () => {
  const f = fixture(); const persist = f.deps.persistInventory;
  f.deps.persistInventory = async () => {};
  await expect(f.run()).rejects.toThrow(/checkpoint/);
  f.deps.persistInventory = persist;
  f.events.length = 0;
  await f.run();
  expect(f.checkpoints).toEqual([f.approval.member.after]);
  expect(f.events).toEqual(['source:readback:Author', 'source:readback:SourceDeploy']);
});

test('reruns recover a completed source wave without rewriting it or reviving a deactivated bridge', async () => {
  const f = fixture(); f.memberFails(true);
  await expect(f.run()).rejects.toThrow('member interruption');
  f.memberFails(false); f.events.length = 0;
  await f.run();
  expect(f.events).toContain('member:deactivate');
  expect(f.events).not.toContain('source:update');
  f.events.length = 0;
  await f.run();
  expect(f.events).not.toContain('source:update');
  expect(f.events).not.toContain('member:deactivate');
});

test('retry rechecks the source template after continuity verification, even if live trust still matches', async () => {
  const f = fixture();
  f.sourceStack.template = structuredClone(f.sourceAfter);
  const verify = f.deps.verifyContinuity;
  f.deps.verifyContinuity = async (request) => {
    const result = await verify(request);
    f.sourceStack.template.Description = 'Concurrent source update';
    return result;
  };
  await expect(f.run()).rejects.toThrow(/source.*template/);
  expect(f.events).toEqual(['verify-continuity']);
});
