import { SUPPORTED_REGIONS } from '../config/supported-regions.js';
import { validLogGroupName, type DiagnosticsLogScope } from './diagnostics-log-scope.js';

export const DIAGNOSTICS_POLICY_VERSION = 2;
export interface DiagnosticsPolicyScope {
  managementAccountId: string;
  organizationId: string;
  instanceArn: string;
  identityStoreId: string;
  logs: DiagnosticsLogScope;
  projectLogs?: DiagnosticsLogScope[];
}
export interface DiagnosticsStatement {
  Effect: 'Allow' | 'Deny'; Action?: string[]; NotAction?: string[];
  Resource?: string[]; NotResource?: string[];
  Condition?: Record<string, Record<string, string>>;
}

// Exact action names, reviewed against the Service Authorization Reference.
// Resource-less list APIs are inherently account/service-wide enumeration.
const enumeration = ['sts:GetCallerIdentity', 'cloudformation:ListStacks', 'codepipeline:ListPipelines',
  'codebuild:ListProjects', 'events:ListEventBuses', 'events:ListRules', 'iam:ListRoles', 'iam:ListPolicies',
  'organizations:DescribeOrganization', 'organizations:ListRoots', 'organizations:ListAccounts',
  'organizations:ListPolicies', 'organizations:ListDelegatedAdministrators', 'sso:ListInstances',
  'codecommit:ListRepositories', 'kms:ListAliases', 'logs:DescribeLogGroups'];
const metadata = ['cloudformation:DescribeStacks', 'cloudformation:DescribeStackEvents', 'cloudformation:ListStackResources',
  'cloudformation:GetTemplate', 'cloudformation:DescribeChangeSet', 'cloudformation:ListChangeSets',
  'codepipeline:GetPipeline', 'codepipeline:GetPipelineState', 'codepipeline:GetPipelineExecution',
  'codepipeline:ListPipelineExecutions', 'codepipeline:ListActionExecutions',
  'codebuild:BatchGetProjects', 'codebuild:ListBuildsForProject', 'codebuild:BatchGetBuilds', 'codebuild:BatchGetBuildBatches',
  'events:DescribeEventBus', 'events:DescribeRule', 'events:ListTargetsByRule', 'events:ListTagsForResource',
  'iam:GetRole', 'iam:ListRolePolicies', 'iam:GetRolePolicy', 'iam:ListAttachedRolePolicies', 'iam:GetPolicy', 'iam:GetPolicyVersion',
  'organizations:DescribeAccount', 'organizations:ListParents', 'organizations:ListChildren',
  'organizations:ListOrganizationalUnitsForParent', 'organizations:ListAccountsForParent',
  'organizations:DescribeOrganizationalUnit', 'organizations:DescribePolicy', 'organizations:ListPoliciesForTarget',
  'organizations:ListTargetsForPolicy', 'organizations:ListTagsForResource',
  'sso:ListPermissionSets', 'sso:DescribePermissionSet', 'sso:GetInlinePolicyForPermissionSet',
  'sso:ListManagedPoliciesInPermissionSet', 'sso:ListAccountsForProvisionedPermissionSet', 'sso:ListAccountAssignments',
  'codecommit:GetRepository', 'codecommit:ListBranches', 'codecommit:GetBranch', 'kms:DescribeKey',
  'ecr:DescribeRepositories', 'ecr:GetRepositoryPolicy'];
const buckets = ['s3:GetBucketLocation', 's3:GetEncryptionConfiguration', 's3:GetBucketVersioning'];
const groups = ['identitystore:ListGroups', 'identitystore:DescribeGroup', 'identitystore:GetGroupId'];
const logs = ['logs:DescribeLogStreams', 'logs:GetLogEvents'];
export const DIAGNOSTICS_ACTION_ALLOWLIST: readonly string[] = Object.freeze([...enumeration, ...metadata, ...buckets, ...groups, ...logs].sort());

/** Shared across accounts; local reads require resource owner = principal account. */
export function buildDiagnosticsPolicy(scope: DiagnosticsPolicyScope): { Version: string; Statement: DiagnosticsStatement[] } {
  const logScopes = [scope.logs, ...(scope.projectLogs ?? [])];
  if (!/^\d{12}$/.test(scope.managementAccountId) || !/^o-[a-z0-9]+$/.test(scope.organizationId) ||
      !/^arn:aws:sso:::instance\/ssoins-[a-f0-9]{16}$/.test(scope.instanceArn) || !/^(?:d-[a-f0-9]{10}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(scope.identityStoreId) ||
      logScopes.some((s) => !/^\d{12}$/.test(s.accountId) || !SUPPORTED_REGIONS.has(s.region) ||
        s.logGroupNames.some((name) => !validLogGroupName(name)))) throw new Error('invalid diagnostics installation or log scope');
  const account = '${aws:PrincipalAccount}'; // valid in conditions/resource paths, NOT ARN account fields
  const local = (service: string, path: string, region = '*') => `arn:aws:${service}:${region}:????????????:${path}`;
  const org = `arn:aws:organizations::${scope.managementAccountId}:`;
  const instanceId = scope.instanceArn.split('/')[1];
  // Actions can only authorize their documented service/resource types. A single
  // union keeps paired Allows/NotResource Denies within the inline policy quota.
  const localResources = [local('cloudformation', 'stack/*/*'), local('codepipeline', '*'), local('codebuild', 'project/*'),
    local('events', 'event-bus/*'), local('events', 'rule/*'), local('iam', 'role/*', ''), local('iam', 'policy/*', ''),
    local('codecommit', '*'), local('kms', 'key/*'), local('ecr', 'repository/*')];
  const globalResources = [...['account', 'ou', 'root', 'policy', 'resourcepolicy'].map((type) => `${org}${type}/${scope.organizationId}/*`),
    'arn:aws:organizations::aws:policy/*', scope.instanceArn, `arn:aws:sso:::permissionSet/${instanceId}/*`,
    `arn:aws:sso:::account/${account}`];
  const Statement: DiagnosticsStatement[] = [
    { Effect: 'Deny', NotAction: [...DIAGNOSTICS_ACTION_ALLOWLIST], Resource: ['*'] },
    { Effect: 'Allow', Action: enumeration, Resource: ['*'] },
  ];
  const boundaries: string[] = [];
  const scoped = (actions: string[], allowed: string[], Condition?: DiagnosticsStatement['Condition']) => {
    Statement.push({ Effect: 'Allow', Action: actions, Resource: allowed, ...(Condition ? { Condition } : {}) });
    boundaries.push(...allowed);
  };
  const globalMetadata = metadata.filter((a) => a.startsWith('organizations:') || a.startsWith('sso:'));
  scoped(metadata.filter((a) => !globalMetadata.includes(a)), localResources, { StringEquals: { 'aws:ResourceAccount': account } });
  // Twelve-character account patterns do not match the AWS-owned "aws" policy
  // namespace. Fail closed if account-owner context is absent, including grants
  // from another resource policy. This wildcard is a Deny, never a grant.
  Statement.push({ Effect: 'Deny', Action: ['*'], Resource: localResources,
    Condition: { StringNotEquals: { 'aws:ResourceAccount': account } } });
  scoped(['iam:GetPolicy', 'iam:GetPolicyVersion'], ['arn:aws:iam::aws:policy/*']);
  scoped(globalMetadata, globalResources);
  scoped(buckets, ['arn:aws:s3:::*'], { StringEquals: { 's3:ResourceAccount': account } });
  Statement.push({ Effect: 'Deny', Action: buckets, Resource: ['*'], Condition: { StringNotEquals: { 's3:ResourceAccount': account } } });
  const store = `arn:aws:identitystore::${scope.managementAccountId}:identitystore/${scope.identityStoreId}`;
  // These APIs authorize BOTH the exact Identitystore and dependent Group /
  // AllGroups resources. A foreign store is denied by the resource fence below.
  // identitystore:IdentityStoreArn is an identity-enhanced session assertion,
  // not the request's target-store key; ordinary SSO profiles do not supply it.
  scoped(groups, [store, 'arn:aws:identitystore:::group/*']);
  const names = [...new Set(logScopes.flatMap((s) => s.logGroupNames.map((n) => `arn:aws:logs:${s.region}:${s.accountId}:log-group:${n}:*`)))].sort();
  if (names.length) {
    // CloudWatch's group ARN (trailing :*) also matches that exact group's
    // :log-stream:<name> ARNs. Only these two actions can use these resources.
    scoped(logs, names, { StringEquals: { 'aws:ResourceAccount': account } });
    Statement.push({ Effect: 'Deny', Action: logs, Resource: ['*'], Condition: { StringNotEquals: { 'aws:ResourceAccount': account } } });
  } else Statement.push({ Effect: 'Deny', Action: logs, Resource: ['*'] });
  // The only exceptions to resource fencing are the exact resource-less APIs.
  // ARNs have distinct service/type namespaces; required multi-resource calls
  // (SSO, Identity Store) include every documented dependent resource here.
  Statement.push({ Effect: 'Deny', NotAction: enumeration, NotResource: [...new Set(boundaries)] });
  const policy = { Version: '2012-10-17', Statement };
  const size = Buffer.byteLength(JSON.stringify(policy), 'utf8');
  if (size > 10_240) throw new Error(`diagnostics inline policy size ${size} exceeds the 10240-byte non-whitespace quota; reduce proven scope, never broaden it`);
  return policy;
}
