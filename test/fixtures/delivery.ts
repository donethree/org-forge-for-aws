import { nativeContext } from './native-context.js';
import { generatedFromInventory } from '../../lib/config/live-context.js';
import { validateOrganizationConfig } from '../../lib/config/schema.js';
import { selectActiveAccounts } from '../../lib/inventory/reconcile.js';
import { buildDeliveryContract } from '../../lib/project-delivery/contract.js';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectDeliveryContract } from '../../lib/project-delivery/types.js';

export function deliveryFixture(projectKey = 'payments') {
  const f = nativeContext();
  const inventory = f.context.inventory;
  const beta = inventory.accounts['project/payments/beta'];
  delete inventory.accounts['project/payments/beta'];
  const owner = inventory.manifest.stacks[beta.stackName];
  owner.accountKeys = [];
  const config = validateOrganizationConfig({ ...f.config, projects: [{ key: projectKey, repository: projectKey,
    environments: { beta: { enabled: true, accountName: `${projectKey}-beta`, email: `aws+${projectKey}-beta@example.com`, deployRegions: ['eu-west-1'] },
      prod: { enabled: true, accountName: `${projectKey}-prod`, email: `aws+${projectKey}-prod@example.com`, deployRegions: ['us-east-1'] },
      sandbox: [{ name: 'dev', enabled: true, accountName: `${projectKey}-dev`, email: `aws+${projectKey}-dev@example.com`, deployRegions: ['eu-west-1'] }] } }] });
  for (const [envKey, accountId] of [['beta', '666666666666'], ['prod', '777777777777'], ['dev', '888888888888']]) {
    const key = `project/${projectKey}/${envKey}`;
    const accountName = `${projectKey}-${envKey}`;
    const logicalId = `${envKey}Account`; const outputKey = `${envKey}AccountId`;
    inventory.accounts[key] = { ...beta, key, projectKey, envKey, accountName, email: `aws+${accountName}@example.com`, accountId, logicalId, outputKey };
    owner.accountKeys.push(key);
    const stack = inventory.stacks[beta.stackName];
    stack.template.Resources[logicalId] = { Type: 'AWS::Organizations::Account', Properties: { AccountName: accountName, Email: `aws+${accountName}@example.com` } };
    stack.physicalIds[logicalId] = accountId; stack.outputs[outputKey] = accountId;
    inventory.accountStates![accountId] = 'ACTIVE';
  }
  inventory.manifest.accounts = inventory.accounts;
  const context = { ...f.context, inventory, active: selectActiveAccounts(config, inventory),
    generated: generatedFromInventory({ config, inventory, identityCenter: f.context.generated.identityCenter }) };
  return { config, context, contract: buildDeliveryContract({ config, context, projectKey, state: 'ready' }) };
}

/** Assembly/template data only; never an executable sample project/CDK app. */
export function deliveryAssemblyFixture(directory: string, contract: ProjectDeliveryContract) {
  const c = contract; const prefix = c.pipeline.stackPrefix;
  const roleArn = `arn:aws:iam::${c.source.accountId}:role/${prefix}Runtime`;
  const tags = [{ Key: 'org-forge:installation', Value: c.installationId }, { Key: 'org-forge:project', Value: c.projectKey }];
  const main: any = { Resources: {
    Runtime: { Type: 'AWS::IAM::Role', Properties: { RoleName: `${prefix}Runtime`, PermissionsBoundary: c.boundaryArn, Tags: tags,
      AssumeRolePolicyDocument: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole', Principal: { Service: ['codepipeline.amazonaws.com', 'codebuild.amazonaws.com'] } }] } } },
    ArtifactBucket: { Type: 'AWS::S3::Bucket', Properties: { BucketName: `${prefix.toLowerCase()}artifacts`, Tags: tags } },
    Build: { Type: 'AWS::CodeBuild::Project', Properties: { Name: `${prefix}Build`, ServiceRole: roleArn, Source: { Type: 'CODEPIPELINE', BuildSpec: 'version: 0.2' }, Artifacts: { Type: 'CODEPIPELINE' }, Tags: tags } },
    Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: c.pipeline.name, RoleArn: roleArn,
      ArtifactStore: { Type: 'S3', Location: `${prefix.toLowerCase()}artifacts` }, Stages: [
        { Name: 'Source', Actions: [{ Name: 'Source', ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' }, Configuration: { RepositoryName: c.repository.name, BranchName: c.repository.branch }, OutputArtifacts: [{ Name: 'SourceOutput' }] }] },
        { Name: 'Build', Actions: [{ Name: 'Build', ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' }, Configuration: { ProjectName: `${prefix}Build` }, InputArtifacts: [{ Name: 'SourceOutput' }] }] },
      ] } },
  }, Parameters: { BootstrapVersion: { Type: 'AWS::SSM::Parameter::Value<String>', Default: `/cdk-bootstrap/${c.bootstrap[c.source.homeRegion].qualifier}/version` } } };
  const support: any = { Resources: { Logs: { Type: 'AWS::Logs::LogGroup', Properties: { LogGroupName: `/aws/codebuild/${prefix}Support`, Tags: tags } } } };
  const properties = (region: string, stackName: string, templateFile: string) => ({ stackName, templateFile, assumeRoleArn: c.bootstrap[region].deployRoleArn,
    cloudFormationExecutionRoleArn: c.bootstrap[region].cfnExecutionRoleArn, bootstrapStackVersionSsmParameter: `/cdk-bootstrap/${c.bootstrap[region].qualifier}/version`, requiresBootstrapStackVersion: 6 });
  const manifest: any = { version: '54.0.0', artifacts: {
    Pipeline: { type: 'aws:cloudformation:stack', environment: `aws://${c.source.accountId}/${c.source.homeRegion}`, dependencies: ['Assets', 'Support'], properties: properties(c.source.homeRegion, c.pipeline.stackName, 'pipeline.template.json') },
    Support: { type: 'aws:cloudformation:stack', environment: `aws://${c.source.accountId}/eu-west-1`, properties: properties('eu-west-1', `${prefix}Support`, 'support.template.json') },
    Assets: { type: 'cdk:asset-manifest', properties: { file: 'assets.json' } },
    BetaApplication: { type: 'aws:cloudformation:stack', environment: 'aws://666666666666/eu-west-1', properties: { stackName: 'ExternalWorkload', templateFile: 'beta.template.json' } },
  } };
  const assets: any = { version: '54.0.0', files: { payload: { source: { path: 'asset.payload', packaging: 'file' }, destinations: {
    source: { region: c.source.homeRegion, bucketName: c.bootstrap[c.source.homeRegion].bucketName, objectKey: 'payload.zip', assumeRoleArn: c.bootstrap[c.source.homeRegion].fileRoleArn },
  } } } };
  const save = () => {
    for (const [name, value] of Object.entries({ 'manifest.json': manifest, 'pipeline.template.json': main, 'support.template.json': support, 'assets.json': assets,
      'beta.template.json': { Resources: { Application: { Type: 'AWS::Lambda::Function' } } } })) writeFileSync(join(directory, name), JSON.stringify(value));
    writeFileSync(join(directory, 'asset.payload'), 'synthetic platform test bytes');
  };
  save(); return { manifest, main, support, assets, save };
}
