import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import { pipelineBinding } from './fixtures/pipeline.js';

// Operator-run: exercises real synthesis and bundling with the frozen dependencies.
const pin = 'arn:aws:ssm:us-west-2:222222222222:parameter/org-forge/project-access/v1/binding';
const installed = { binding: pipelineBinding, organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org') };

test.each([
  { label: 'legacy binding with imports', importControl: undefined, importedAccounts: [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }], hasImports: true },
  { label: 'automatic binding with imports', importControl: 'automatic-v1', importedAccounts: [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }], hasImports: true },
  { label: 'automatic binding with imports omitted', importControl: 'automatic-v1', hasImports: false },
  { label: 'automatic binding with empty imports', importControl: 'automatic-v1', importedAccounts: [], hasImports: false },
] as const)('the installed pipeline keeps its identities and gates the writer ($label)', (scenario) => {
  const { importControl, hasImports } = scenario;
  const binding = { ...installed.binding, ...(importControl ? { importControl } : {}) };
  const options = { ...installed, binding, ...('importedAccounts' in scenario ? { importedAccounts: scenario.importedAccounts } : {}) };
  const template = (publishProjectAccess: boolean) => Template.fromStack(new OrganizationPipelineStack(
    new App({ context: { '@aws-cdk/core:versionReporting': false } }), 'OrganizationPipelineStack', { ...options, publishProjectAccess }));
  const old = template(false);
  const updated = template(true);
  old.hasResourceProperties('AWS::CodePipeline::Pipeline', { RestartExecutionOnUpdate: true, ExecutionMode: 'QUEUED' });
  updated.hasResourceProperties('AWS::CodePipeline::Pipeline', { RestartExecutionOnUpdate: true, ExecutionMode: 'QUEUED' });
  const actions = (t: Template, stage: string): any[] => Object.values(t.findResources('AWS::CodePipeline::Pipeline'))[0]
    .Properties.Stages.find((s: any) => s.Name === stage).Actions;
  const [source] = actions(updated, 'Source');
  const [oldSource] = actions(old, 'Source');
  const { Namespace: namespace, ...sourceWiring } = source;
  const { Namespace: oldNamespace, ...oldSourceWiring } = oldSource;
  expect(sourceWiring).toEqual(oldSourceWiring);
  if (hasImports) expect(namespace).toBe(oldNamespace);
  expect(namespace).toEqual(expect.any(String));
  for (const type of ['AWS::S3::Bucket', 'AWS::CodePipeline::Pipeline']) {
    expect(Object.keys(updated.findResources(type))).toEqual(Object.keys(old.findResources(type)));
  }
  const oldActions = actions(old, 'Foundation');
  const newActions = actions(updated, 'Foundation');
  expect(newActions.map((a) => [a.Name, a.RunOrder])).toEqual(oldActions.map((a) => [a.Name, a.RunOrder]));
  const reconcile = newActions.find(({ Name }) => Name === 'Reconcile');
  expect(newActions.find(({ Name }) => Name === 'ApproveFoundation').RunOrder).toBeLessThan(reconcile.RunOrder);
  const imports = newActions.find(({ Name }) => Name === 'ImportAccounts');
  if (hasImports) expect(reconcile.RunOrder).toBeLessThan(imports.RunOrder);
  else expect(imports).toBeUndefined();
  expect(reconcile.Configuration.ProjectName).toEqual(oldActions.find(({ Name }) => Name === 'Reconcile').Configuration.ProjectName);
  expect(reconcile.InputArtifacts).toEqual(source.OutputArtifacts);
  const variables = JSON.parse(reconcile.Configuration.EnvironmentVariables);
  expect(variables).toContainEqual({ name: 'ORG_FORGE_ACCESS_REVISION', type: 'PLAINTEXT', value: `#{${namespace}.CommitId}` });
  const projectId = reconcile.Configuration.ProjectName.Ref;
  const project = updated.findResources('AWS::CodeBuild::Project')[projectId];
  const deployRole = Object.entries(updated.findResources('AWS::IAM::Role')).find(([, r]) => r.Properties.RoleName === 'OrgForgeDeployBuildRole')!;
  expect(old.findResources('AWS::IAM::Role')[deployRole[0]]).toEqual(deployRole[1]);
  expect(project.Properties.ServiceRole).toEqual({ 'Fn::GetAtt': [deployRole[0], 'Arn'] });
  expect(project.Properties.Name).toBeUndefined();
  expect(JSON.stringify(project)).toContain('bin/reconcile-project-access.ts');
  updated.resourceCountIs('AWS::Organizations::Account', 0);
  updated.resourceCountIs('AWS::SSM::Parameter', 0);
  updated.resourceCountIs('AWS::Lambda::Alias', 0);
  const [[versionId]] = Object.entries(updated.findResources('AWS::Lambda::Version'));
  const [[policyId, policyResource]] = Object.entries(updated.findResources('AWS::IAM::Policy')).filter(([, r]) =>
    JSON.stringify(r).includes('lambda:InvokeFunction'));
  expect(JSON.stringify(updated.findResources('AWS::IAM::Policy')).match(/lambda:InvokeFunction/g)).toHaveLength(1);
  expect(project.DependsOn ?? []).not.toContain(policyId);
  expect(policyResource.Properties.Roles).toEqual([{ Ref: deployRole[0] }]);
  for (const statement of policyResource.Properties.PolicyDocument.Statement.filter((s: any) => s.Effect === 'Allow')) {
    expect(statement.Condition.ArnEquals['codebuild:ProjectArn']).toEqual({ 'Fn::GetAtt': [projectId, 'Arn'] });
  }
  const statements = policyResource.Properties.PolicyDocument.Statement;
  const invoke = statements.find((s: any) => s.Action === 'lambda:InvokeFunction');
  expect(JSON.stringify(invoke.Resource)).toContain(versionId);
  expect(JSON.stringify(invoke.Resource)).not.toMatch(/\*|\$LATEST/);
  expect(statements.find((s: any) => s.Effect === 'Allow' && s.Action === 'ssm:PutParameter').Resource).toBe(pin);
  expect(statements.find((s: any) => s.Effect === 'Allow' && s.Action === 'ssm:GetParameter').Resource).toBe(pin);
  expect(statements.find((s: any) => s.Action === 'sso:ListPermissionSets').Resource).toBe('arn:aws:sso:::instance/*');
  expect(JSON.stringify(policyResource)).not.toContain('ssm:DeleteParameter');
  const executionPolicy = Object.values(updated.findResources('AWS::IAM::Policy')).find((r) =>
    JSON.stringify(r).includes('identitystore:CreateGroup'))!;
  expect(JSON.stringify(executionPolicy)).not.toMatch(/ssm:PutParameter|CreateGroupMembership|DeleteAccountAssignment|DeletePermissionSet/);
  expect(executionPolicy.Properties.PolicyDocument.Statement.find((s: any) => s.Action === 'ssm:GetParameter').Resource).toBe(pin);
});
