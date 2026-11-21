import { expect, test } from 'vitest';
import { buildDiagnosticsPolicy, type DiagnosticsPolicyScope } from '../lib/access/diagnostics-policy.js';

const scope: DiagnosticsPolicyScope = { managementAccountId: '111111111111', organizationId: 'o-example',
  instanceArn: 'arn:aws:sso:::instance/ssoins-1234567890123456', identityStoreId: 'd-1234567890',
  logs: { accountId: '222222222222', region: 'us-west-2', logGroupNames: ['/aws/codebuild/Synth', '/aws/codebuild/Update', '/aws/codebuild/Reconcile'] } };

// Deliberately small evaluator for this builder's Action/NotAction, Resource/
// NotResource and String/Arn Equals/NotEquals subset, not an IAM simulator.
function decision(action: string, resource: string, account = '222222222222', externalGrant = false,
  context: Record<string, string | undefined> = {}, input = scope): boolean {
  const wildcard = (pattern: string, value: string) => {
    const start = pattern.startsWith('arn:') ? pattern.split(':', 5).join(':').length + 1 : 0;
    const validPosition = pattern.slice(0, start) + pattern.slice(start).replaceAll('${aws:PrincipalAccount}', account);
    return new RegExp(`^${validPosition.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.')}$`).test(value);
  };
  const resourceOwner = resource.split(':')[4];
  const requestContext: Record<string, string | undefined> = { ...(resourceOwner && /^\d{12}$/.test(resourceOwner) ? { 'aws:ResourceAccount': resourceOwner } : {}), ...context };
  let allow = externalGrant;
  for (const s of buildDiagnosticsPolicy(input).Statement) {
    const selected = s.Action ? s.Action.some((a) => wildcard(a, action)) : !s.NotAction!.includes(action);
    const resources = s.Resource ?? s.NotResource!;
    const matches = resources.some((r) => wildcard(r, resource));
    const condition = Object.entries(s.Condition ?? {}).every(([op, pairs]) => Object.entries(pairs).every(([key, val]) => {
      const equal = requestContext[key] === val.replaceAll('${aws:PrincipalAccount}', account);
      return op.endsWith('NotEquals') ? !equal : equal;
    }));
    if (!selected || (s.NotResource ? matches : !matches) || !condition) continue;
    if (s.Effect === 'Deny') return false;
    allow = true;
  }
  return allow;
}

test('policy reads account-local metadata but explicit denies fence foreign resource-policy grants', () => {
  for (const [action, resource] of [
    ['cloudformation:GetTemplate', 'arn:aws:cloudformation:us-west-2:222222222222:stack/MemberBaselineStack/id'],
    ['codepipeline:GetPipeline', 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline'],
    ['codebuild:BatchGetBuilds', 'arn:aws:codebuild:us-west-2:222222222222:project/Synth'],
    ['events:ListTargetsByRule', 'arn:aws:events:us-west-2:222222222222:rule/default-rule'],
    ['iam:GetRole', 'arn:aws:iam::222222222222:role/Deploy'],
    ['kms:DescribeKey', 'arn:aws:kms:us-west-2:222222222222:key/id'],
    ['ecr:GetRepositoryPolicy', 'arn:aws:ecr:us-west-2:222222222222:repository/app'],
    ['codecommit:GetRepository', 'arn:aws:codecommit:us-west-2:222222222222:app'],
  ]) {
    expect(decision(action, resource), action).toBe(true);
    expect(decision(action, resource.replace('222222222222', '999999999999'), undefined, true), action).toBe(false);
  }
  expect(decision('iam:GetPolicyVersion', 'arn:aws:iam::aws:policy/ReadOnlyAccess')).toBe(true);
});

test('no writes, tokens, secrets, data access, unmask or role assumption even with external grants', () => {
  for (const action of ['sts:AssumeRole', 'sts:AssumeRoleWithWebIdentity', 'iam:PassRole', 's3:GetObject', 's3:ListBucket',
    'kms:Decrypt', 'ecr:GetAuthorizationToken', 'ecr:BatchGetImage', 'ssm:GetParameter', 'secretsmanager:GetSecretValue',
    'codecommit:GitPull', 'codecommit:GetFile', 'codecommit:GetCommit', 'codepipeline:PutApprovalResult',
    'codepipeline:StartPipelineExecution', 'codebuild:StartBuild', 'logs:StartQuery', 'logs:Unmask', 'identitystore:ListUsers']) {
    expect(decision(action, '*', undefined, true), action).toBe(false);
  }
  const policy = buildDiagnosticsPolicy(scope);
  const allows = policy.Statement.filter((s) => s.Effect === 'Allow').flatMap((s) => s.Action!);
  expect(allows.every((a) => !a.includes('*'))).toBe(true);
  expect(new Set(allows)).toEqual(new Set(policy.Statement.find((s) => s.NotAction)!.NotAction));
});

test('platform log reads use only proven group/stream ARNs, never application logs', () => {
  expect(decision('logs:DescribeLogStreams', 'arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/Synth:*')).toBe(true);
  expect(decision('logs:GetLogEvents', 'arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/Synth:log-stream:build')).toBe(true);
  for (const resource of ['arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/Application:log-stream:build',
    'arn:aws:logs:us-west-2:999999999999:log-group:/aws/codebuild/Synth:log-stream:build',
    'arn:aws:logs:eu-west-1:222222222222:log-group:/aws/codebuild/Synth:log-stream:build']) {
    expect(decision('logs:GetLogEvents', resource, undefined, true)).toBe(false);
  }
  expect(decision('logs:GetLogEvents', '*', undefined, true, {}, { ...scope, logs: { ...scope.logs, logGroupNames: [] } })).toBe(false);
});

test('shared permission set uses current principal account and installation-scoped global resources', () => {
  expect(decision('iam:GetRole', 'arn:aws:iam::333333333333:role/Deploy', '333333333333')).toBe(true);
  expect(decision('sso:DescribePermissionSet', 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1234567890123456')).toBe(true);
  expect(decision('sso:DescribePermissionSet', 'arn:aws:sso:::permissionSet/ssoins-0000000000000000/ps-1234567890123456', undefined, true)).toBe(false);
  expect(decision('organizations:DescribeAccount', 'arn:aws:organizations::111111111111:account/o-example/333333333333')).toBe(true);
  expect(decision('organizations:DescribeAccount', 'arn:aws:organizations::111111111111:account/o-foreign/333333333333', undefined, true)).toBe(false);
  const store = 'arn:aws:identitystore::111111111111:identitystore/d-1234567890';
  // Ordinary SSO role sessions do not have identity-enhanced context assertions.
  // Both required resource authorizations must pass for the same API request.
  expect(decision('identitystore:ListGroups', 'arn:aws:identitystore:::group/*')).toBe(true);
  expect(decision('identitystore:ListGroups', store)).toBe(true);
  expect(decision('identitystore:ListGroups', store + 'foreign', undefined, true)).toBe(false);
});

test('bucket metadata uses the real encryption IAM action and owner condition', () => {
  expect(decision('s3:GetEncryptionConfiguration', 'arn:aws:s3:::artifacts', undefined, false, { 's3:ResourceAccount': '222222222222' })).toBe(true);
  expect(decision('s3:GetEncryptionConfiguration', 'arn:aws:s3:::foreign', undefined, true, { 's3:ResourceAccount': '999999999999' })).toBe(false);
  expect(decision('s3:GetEncryptionConfiguration', 'arn:aws:s3:::unknown', undefined, true)).toBe(false);
});

test('policy fits inline quotas and fails closed instead of broadening oversized or malformed scope', () => {
  const policy = buildDiagnosticsPolicy(scope);
  expect(Buffer.byteLength(JSON.stringify(policy))).toBeLessThanOrEqual(10_240);
  expect(buildDiagnosticsPolicy({ ...scope, logs: { ...scope.logs, logGroupNames: [...scope.logs.logGroupNames].reverse() } })).toEqual(policy);
  expect(() => buildDiagnosticsPolicy({ ...scope, logs: { ...scope.logs, logGroupNames: ['*'] } })).toThrow(/scope|log/i);
  expect(() => buildDiagnosticsPolicy({ ...scope, instanceArn: '*' })).toThrow(/scope|instance/i);
  expect(() => buildDiagnosticsPolicy({ ...scope, logs: { ...scope.logs, logGroupNames: Array.from({ length: 100 }, (_, i) => '/aws/codebuild/' + i + 'x'.repeat(300)) } })).toThrow(/size|quota/i);
});

test('the three organization build jobs fit even with maximum-length CodeBuild physical names', () => {
  const policy = buildDiagnosticsPolicy({ ...scope, logs: { ...scope.logs,
    logGroupNames: ['Synth', 'Update', 'Reconcile'].map((job) => '/aws/codebuild/' + job.padEnd(255, 'x')) } });
  expect(Buffer.byteLength(JSON.stringify(policy))).toBeLessThanOrEqual(10_240);
  expect(decision('logs:GetLogEvents', 'arn:aws:logs:us-west-2:222222222222:log-group:/aws/codebuild/Synth2:log-stream:build', undefined, true)).toBe(false);
});

test('policy variables occur only after the fifth ARN colon and local resource owners must match', () => {
  for (const s of buildDiagnosticsPolicy(scope).Statement) for (const r of s.Resource ?? s.NotResource ?? []) {
    expect(r.split(':', 5).join(':'), r).not.toContain('${');
  }
  const local = 'arn:aws:iam::222222222222:role/Deploy';
  expect(decision('iam:GetRole', local)).toBe(true);
  expect(decision('iam:GetRole', local, undefined, true, { 'aws:ResourceAccount': undefined })).toBe(false);
  expect(decision('iam:GetRole', local, undefined, true, { 'aws:ResourceAccount': '999999999999' })).toBe(false);
  expect(decision('cloudformation:ListStacks', '*')).toBe(true);
});

test('legacy UUID identity stores get the same scoped metadata access without identity-enhanced credentials', () => {
  const legacy = { ...scope, identityStoreId: '12345678-1234-1234-1234-123456789abc' };
  const store = `arn:aws:identitystore::111111111111:identitystore/${legacy.identityStoreId}`;
  expect(decision('identitystore:ListGroups', store, undefined, false, {}, legacy)).toBe(true);
  expect(decision('identitystore:ListGroups', 'arn:aws:identitystore:::group/*', undefined, false, {}, legacy)).toBe(true);
});

test('project build logs remain exact and account-local even with an external resource grant', () => {
  const input = { ...scope, projectLogs: [{ accountId: '333333333333', region: 'eu-west-1', logGroupNames: ['/aws/codebuild/PaymentsBuild'] }] };
  const stream = 'arn:aws:logs:eu-west-1:333333333333:log-group:/aws/codebuild/PaymentsBuild:log-stream:build';
  expect(decision('logs:GetLogEvents', stream, '333333333333', false, {}, input)).toBe(true);
  expect(decision('logs:GetLogEvents', stream, '222222222222', true, {}, input)).toBe(false);
  expect(decision('logs:GetLogEvents', stream.replace('PaymentsBuild', 'Runtime'), '333333333333', true, {}, input)).toBe(false);
  expect(decision('codebuild:BatchGetBuildBatches', 'arn:aws:codebuild:eu-west-1:333333333333:project/PaymentsBuild', '333333333333', false, {}, input)).toBe(true);
  expect(decision('codebuild:RetryBuildBatch', '*', '333333333333', true, {}, input)).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(buildDiagnosticsPolicy(input)))).toBeLessThanOrEqual(10_240);
});
