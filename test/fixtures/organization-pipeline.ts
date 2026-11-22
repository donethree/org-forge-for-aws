import type { CfnTemplate } from '../../lib/inventory/types.js';

/** Hand-written native data for lifecycle/readiness tests, not CDK output. */
export function organizationPipelineTemplate(): CfnTemplate {
  const roleArn = 'arn:aws:iam::222222222222:role/OrgForgePipelineRole';
  const source = [{ Name: 'SourceOutput' }];
  const assembly = [{ Name: 'SynthOutput' }];
  const buildAction = (name: string, project: string, input: typeof source, output: typeof source = []) => ({
    Name: name, ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' },
    Configuration: { ProjectName: project }, InputArtifacts: input, OutputArtifacts: output,
  });
  const buildProject = (name: string) => ({ Type: 'AWS::CodeBuild::Project', Properties: {
    Name: name, Source: { Type: 'CODEPIPELINE' }, Artifacts: { Type: 'CODEPIPELINE' },
  } });
  return { Resources: {
    PipelineRole: { Type: 'AWS::IAM::Role', Properties: { RoleName: 'OrgForgePipelineRole' } },
    Artifacts: { Type: 'AWS::S3::Bucket', Properties: { BucketName: 'fixture-organization-artifacts' } },
    Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: {
      Name: 'OrgForgeOrganizationPipeline', PipelineType: 'V2', ExecutionMode: 'QUEUED', RoleArn: roleArn,
      ArtifactStore: { Type: 'S3', Location: 'fixture-organization-artifacts' },
      Stages: [
        { Name: 'Source', Actions: [{ Name: 'OrganizationSource',
          ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' },
          Configuration: { RepositoryName: 'organization', BranchName: 'main', PollForSourceChanges: false }, OutputArtifacts: source,
        }] },
        { Name: 'Build', Actions: [buildAction('Synth', 'InstalledSynth', source, assembly)] },
        { Name: 'UpdatePipeline', Actions: [buildAction('SelfMutate', 'InstalledUpdate', assembly)] },
        { Name: 'Foundation', Actions: [{ Name: 'ApproveFoundation',
          ActionTypeId: { Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' },
        }] },
        { Name: 'Reconcile', Actions: [buildAction('Reconcile', 'InstalledReconcile', source)] },
      ],
    } },
    Synth: buildProject('InstalledSynth'), Update: buildProject('InstalledUpdate'), Reconcile: buildProject('InstalledReconcile'),
    SourceChange: { Type: 'AWS::Events::Rule', Properties: {
      EventPattern: { source: ['aws.codecommit'], 'detail-type': ['CodeCommit Repository State Change'] },
      Targets: [{ Id: 'Pipeline', Arn: 'arn:aws:codepipeline:us-west-2:222222222222:OrgForgeOrganizationPipeline', RoleArn: roleArn }],
    } },
  } };
}
