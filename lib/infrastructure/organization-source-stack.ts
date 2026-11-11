import { CfnOutput, RemovalPolicy, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import { Repository } from 'aws-cdk-lib/aws-codecommit';
import type { Construct } from 'constructs';
import { parsePipelineBinding, pipelineEnvironment, type OrganizationPipelineBinding } from './pipeline-binding.js';
import { nativeSynthesizer } from '../bootstrap/native-synthesizer.js';

export class OrganizationSourceStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { binding: OrganizationPipelineBinding }) {
    const binding = parsePipelineBinding(props.binding);
    super(scope, id, { ...props, synthesizer: props.synthesizer ?? nativeSynthesizer(), env: pipelineEnvironment(binding, props.env) });
    Tags.of(this).add('org-forge:installation', binding.installationId);
    const repository = new Repository(this, 'OrganizationRepository', { repositoryName: binding.repositoryName, description: 'Organization foundation GitOps source' });
    repository.applyRemovalPolicy(RemovalPolicy.RETAIN);
    new CfnOutput(this, 'RepositoryArn', { value: repository.repositoryArn });
    new CfnOutput(this, 'RepositoryCloneUrl', { value: repository.repositoryCloneUrlHttp });
  }
}
