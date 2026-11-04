import * as iam from 'aws-cdk-lib/aws-iam';
import { parseDeliveryContract } from './contract.js';
import type { ProjectDeliveryContract } from './types.js';

const allow = (actions: string[], resources: string[], conditions?: Record<string, any>) => new iam.PolicyStatement({ actions, resources, conditions });
const deny = (actions: string[], resources: string[], conditions?: Record<string, any>) => new iam.PolicyStatement({ effect: iam.Effect.DENY, actions, resources, conditions });
const repositoryRead = ['codecommit:GitPull', 'codecommit:GetRepository', 'codecommit:GetBranch', 'codecommit:GetCommit', 'codecommit:BatchGetCommits', 'codecommit:GetFolder', 'codecommit:GetFile', 'codecommit:GetBlob', 'codecommit:UploadArchive', 'codecommit:GetUploadArchiveStatus', 'codecommit:CancelUploadArchive'];
const repositoryWrite = ['codecommit:GitPush', 'codecommit:PutFile', 'codecommit:DeleteFile', 'codecommit:CreateBranch', 'codecommit:DeleteBranch', 'codecommit:CreatePullRequest', 'codecommit:UpdatePullRequest*', 'codecommit:MergeBranchesBy*', 'codecommit:MergePullRequestBy*'];
const identityTags = ['org-forge:installation', 'org-forge:project'];

/** The protected branch-author identity: repository authoring plus the fences
 * that keep platform-owned identities and stacks intact. Deployment authority
 * is not granted here — the beta/prod admin runs the first CDK deploy. */
export function sourceProjectStatements(input: ProjectDeliveryContract): iam.PolicyStatement[] {
  const c = parseDeliveryContract(input);
  if (c.state === 'inactive') return [deny(['*'], ['*'])];
  const foundation = `arn:aws:cloudformation:${c.source.homeRegion}:${c.source.accountId}:stack/${c.source.foundationStackName}/*`;
  return [
    deny(['iam:UntagRole', 'kms:UntagResource'], ['*'], { 'ForAnyValue:StringEquals': { 'aws:TagKeys': identityTags } }),
    new iam.PolicyStatement({ effect: iam.Effect.DENY, notActions: ['cloudformation:Describe*', 'cloudformation:Get*', 'cloudformation:List*'], resources: [foundation] }),
    allow(repositoryRead, [c.repository.arn]),
    allow(repositoryWrite, [c.repository.arn]),
  ];
}

export function memberAuthorTrust(input: { contract: ProjectDeliveryContract; envKey: string; identityCenterEnabled: boolean }): iam.PolicyDocument {
  const c = parseDeliveryContract(input.contract); const member = c.members[input.envKey];
  if (!['beta', 'prod'].includes(input.envKey) || !member?.authorBridgeRoleArn) throw new Error('delivery author bridge exists only for active beta/prod members');
  if (c.state === 'inactive') return new iam.PolicyDocument({ statements: [new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['sts:AssumeRole'], principals: [new iam.AnyPrincipal()] })] });
  const root = new iam.ArnPrincipal(`arn:aws:iam::${member.accountId}:root`);
  return new iam.PolicyDocument({ statements: [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], principals: [root],
    conditions: { ArnEquals: { 'aws:PrincipalArn': `arn:aws:iam::${member.accountId}:role/OrganizationAccountAccessRole` } } }),
  ...(input.identityCenterEnabled ? [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], principals: [root], conditions: { ArnLike: { 'aws:PrincipalArn': [
    `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_OrganizationAdmin_*`,
    `arn:aws:iam::${member.accountId}:role/aws-reserved/sso.amazonaws.com/*/AWSReservedSSO_OrganizationAdmin_*`,
  ] } } })] : [])] });
}
