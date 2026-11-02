import * as iam from 'aws-cdk-lib/aws-iam';

const writeApis = ['GitPush', 'CreateBranch', 'CreateCommit', 'PutFile', 'DeleteFile', 'DeleteBranch', 'MergeBranchesByFastForward',
  'MergeBranchesBySquash', 'MergeBranchesByThreeWay', 'MergePullRequestByFastForward', 'MergePullRequestBySquash', 'MergePullRequestByThreeWay'];
export function developerRepositoryStatements(input: { repositories: { arn: string; branch: string }[] }): iam.PolicyStatement[] {
  const statements = [new iam.PolicyStatement({ actions: ['codecommit:ListRepositories'], resources: ['*'] }),
    new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: ['codecommit:OverridePullRequestApprovalRules', 'codecommit:Create*ApprovalRule*',
      'codecommit:Update*ApprovalRule*', 'codecommit:Delete*ApprovalRule*', 'codecommit:Associate*ApprovalRule*', 'codecommit:Disassociate*ApprovalRule*',
      'codecommit:BatchAssociate*ApprovalRule*', 'codecommit:BatchDisassociate*ApprovalRule*', 'codecommit:UpdateDefaultBranch', 'codecommit:DeleteRepository',
      'codecommit:UpdateRepository*', 'codecommit:TagResource', 'codecommit:UntagResource', 'iam:*', 'codebuild:*', 'cloudformation:*', 'sts:AssumeRole'], resources: ['*'] })];
  for (const { arn, branch } of input.repositories) {
    const reference = `refs/heads/${branch}`;
    statements.push(new iam.PolicyStatement({ actions: ['codecommit:GitPull', 'codecommit:Get*', 'codecommit:BatchGet*', 'codecommit:Describe*', 'codecommit:List*',
      'codecommit:CreatePullRequest', 'codecommit:UpdatePullRequestTitle', 'codecommit:UpdatePullRequestDescription', 'codecommit:PostComment*', 'codecommit:UpdateComment',
      'codecommit:DeleteCommentContent', 'codecommit:UpdatePullRequestApprovalState', 'codecommit:EvaluatePullRequestApprovalRules', 'codecommit:GitPush'], resources: [arn] }),
    new iam.PolicyStatement({ actions: writeApis.filter((a) => a !== 'GitPush').map((a) => `codecommit:${a}`), resources: [arn],
      conditions: { 'ForAllValues:StringNotEquals': { 'codecommit:References': [reference] }, Null: { 'codecommit:References': 'false' } } }),
    new iam.PolicyStatement({ effect: iam.Effect.DENY, actions: writeApis.map((a) => `codecommit:${a}`), resources: [arn],
      conditions: { 'ForAnyValue:StringEquals': { 'codecommit:References': [reference] }, Null: { 'codecommit:References': 'false' } } }));
  }
  return statements;
}

export function permissionSetInlinePolicy(statements: iam.PolicyStatement[]): Record<string, any> {
  const policy = new iam.PolicyDocument({ statements }).toJSON();
  if (JSON.stringify(policy).length > 10240) throw new Error('generated Identity Center inline policy exceeds the 10240 non-whitespace character quota');
  return policy;
}
