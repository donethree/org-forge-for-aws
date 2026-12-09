import { App, Stack } from 'aws-cdk-lib';
import { CfnPermissionSet, CfnAssignment } from 'aws-cdk-lib/aws-sso';
import { expect, test } from 'vitest';
import { developerRepositoryStatements, permissionSetInlinePolicy } from '../lib/project-delivery/repository-permissions.js';
import { composeDelegatedAccess } from '../lib/access/composition.js';
import { resolveAccessAssignments } from '../lib/access/resolve-access.js';
import { validateOrganizationConfig } from '../lib/config/schema.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { policyDecision } from './fixtures/authorization.js';

// Independently audited against the 2026-11-01 CodeCommit service-reference
// action/resource/condition table and AWS conditional-branch guide. Git's
// no-reference receive-pack authorization is not an actual branch mutation.
const branchWrites = ['GitPush', 'CreateBranch', 'CreateCommit', 'PutFile', 'DeleteFile', 'DeleteBranch',
  'MergeBranchesByFastForward', 'MergeBranchesBySquash', 'MergeBranchesByThreeWay',
  'MergePullRequestByFastForward', 'MergePullRequestBySquash', 'MergePullRequestByThreeWay'];
const repo = 'arn:aws:codecommit:us-west-2:333333333333:payments';
function statements(branch = 'main') { return permissionSetInlinePolicy(developerRepositoryStatements({ repositories: [{ arn: repo, branch }] })).Statement as any[]; }

test.each(branchWrites)('developer %s is allowed only on feature refs, never the protected branch or a mixed-ref request', (api) => {
  const p = statements(); const action = `codecommit:${api}`;
  expect(policyDecision(p, action, repo, { 'codecommit:References': ['refs/heads/feature/payments'] })).toBe('allow');
  expect(policyDecision(p, action, repo, { 'codecommit:References': ['refs/heads/main'] })).not.toBe('allow');
  expect(policyDecision(p, action, repo, { 'codecommit:References': ['refs/heads/feature/payments', 'refs/heads/main'] })).toBe('deny');
  if (api !== 'GitPush') expect(policyDecision(p, action, repo)).not.toBe('allow');
});

test('GitPush without References permits only protocol negotiation; the subsequent protected-ref mutation is explicitly denied', () => {
  const p = statements('delivery/release');
  expect(policyDecision(p, 'codecommit:GitPush', repo)).toBe('allow');
  expect(policyDecision(p, 'codecommit:GitPush', repo, { 'codecommit:References': ['refs/heads/delivery/release'] })).toBe('deny');
  expect(policyDecision(p, 'codecommit:GitPush', repo, { 'codecommit:References': ['refs/heads/feature/change'] })).toBe('allow');
});

test('clone/read/PR participation works without permitting approval overrides, default-branch changes or privileged job/role reconfiguration', () => {
  const p = statements();
  for (const api of ['GitPull', 'GetRepository', 'GetBranch', 'GetCommit', 'GetPullRequest', 'CreatePullRequest', 'PostCommentForPullRequest', 'UpdatePullRequestTitle', 'UpdatePullRequestDescription']) {
    expect(policyDecision(p, `codecommit:${api}`, repo)).toBe('allow');
  }
  for (const api of ['OverridePullRequestApprovalRules', 'CreatePullRequestApprovalRule', 'UpdatePullRequestApprovalRuleContent', 'DeletePullRequestApprovalRule',
    'CreateApprovalRuleTemplate', 'UpdateApprovalRuleTemplateContent', 'AssociateApprovalRuleTemplateWithRepository', 'DisassociateApprovalRuleTemplateFromRepository', 'UpdateDefaultBranch', 'DeleteRepository', 'UpdateRepositoryName']) {
    expect(policyDecision([...p, { Effect: 'Allow', Action: '*', Resource: '*' }], `codecommit:${api}`, repo)).toBe('deny');
  }
  for (const action of ['codebuild:StartBuild', 'codebuild:UpdateProject', 'iam:PutRolePolicy', 'iam:PassRole', 'cloudformation:CreateStack', 'sts:AssumeRole']) {
    expect(policyDecision(p, action, '*')).not.toBe('allow');
  }
  expect(policyDecision(p, 'codecommit:GitPull', 'arn:aws:codecommit:us-west-2:222222222222:organization')).not.toBe('allow');
});

test('developer managed-policy grants cannot silently bypass generated protected-branch authorization', () => {
  const f = deliveryFixture();
  f.config.identity.permissionSets.CodeCommitDeveloper.policies = ['arn:aws:iam::aws:policy/AWSCodeCommitPowerUser'];
  expect(() => validateOrganizationConfig(f.config)).toThrow(/CodeCommitDeveloper|managed.*polic|generated/i);
});

test('generated permission-set capacity is checked before emitting an oversized inline policy', () => {
  const repositories = Array.from({ length: 30 }, (_, i) => ({ arn: `arn:aws:codecommit:us-west-2:333333333333:project-${i}`, branch: 'main' }));
  expect(() => permissionSetInlinePolicy(developerRepositoryStatements({ repositories }))).toThrow(/quota|10240|capacity/i);
});

test('real delegated permission sets use generated inline developer/approval policies, with distinct source and org-infra approver assignments', () => {
  const f = deliveryFixture(); f.config.identity.enabled = true;
  const access = composeDelegatedAccess(new App(), { config: f.config, generated: f.context.generated, eligibleProjectKeys: new Set() })!;
  const sets = access.resources.node.findAll().filter((n): n is CfnPermissionSet => n instanceof CfnPermissionSet);
  const developer = sets.find((s) => s.name === 'CodeCommitDeveloper')!;
  expect(developer.managedPolicies ?? []).toEqual([]);
  expect(policyDecision((access.resources.resolve(developer.inlinePolicy) as any).Statement, 'codecommit:GitPush', repo, { 'codecommit:References': ['refs/heads/main'] })).toBe('deny');
  expect(sets.some((s) => s.name === 'OrganizationAdmin')).toBe(false);
  const assignments = resolveAccessAssignments({ config: f.config, generated: f.context.generated }).member;
  expect(assignments.filter((a) => a.group === 'ReleaseApprovers').map((a) => a.accountId).sort()).toEqual(['222222222222', '333333333333']);
  const approver = (access.resources.resolve(sets.find((s) => s.name === 'ReleaseApprover')!.inlinePolicy) as any).Statement;
  expect(policyDecision(approver, 'codepipeline:PutApprovalResult', 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline/Foundation/ApproveFoundation')).toBe('allow');
  expect(policyDecision(approver, 'codepipeline:PutApprovalResult', 'arn:aws:codepipeline:us-west-2:333333333333:ForeignPipeline/Release/Approve')).toBe('deny');
});

test('disabled identity does not resolve any identity projection while project reorder preserves assignment tuple identities', () => {
  const f = deliveryFixture();
  expect(composeDelegatedAccess(new App(), { config: f.config, eligibleProjectKeys: new Set(), generated: new Proxy(f.context.generated, { get() { throw new Error('identity projection must not be read'); } }) })).toBeUndefined();
  f.config.identity.enabled = true;
  f.config.projects.push({ key: 'analytics', templateVersion: '1.0', repository: 'analytics', delivery: { enabled: true, branch: 'main' }, scps: [], environments: {
    beta: { enabled: true, accountName: 'analytics-beta', email: 'aws+analytics-beta@example.com' } } });
  f.context.generated.accountIds.projects!.analytics = { beta: '999999999999' };
  const assignments = () => {
    const stack = composeDelegatedAccess(new App({ autoSynth: false }), { config: f.config, generated: f.context.generated, eligibleProjectKeys: new Set() })!.assignments;
    return Object.fromEntries(stack.node.findAll().filter((n): n is CfnAssignment => n instanceof CfnAssignment).map((n) => [Stack.of(n).getLogicalId(n), stack.resolve({ permissionSetArn: n.permissionSetArn, principalId: n.principalId, targetId: n.targetId })]));
  };
  const before = assignments(); f.config.projects.reverse();
  expect(assignments()).toEqual(before);
});
