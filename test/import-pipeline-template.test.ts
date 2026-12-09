import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { OrganizationPipelineStack, organizationArtifactBucketName } from '../lib/infrastructure/organization-pipeline-stack.js';
import type { OrganizationPipelineBinding } from '../lib/infrastructure/pipeline-binding.js';

const legacy: OrganizationPipelineBinding = { version: 1, installationId: 'org-forge:111111111111:o-example123', managementAccountId: '111111111111',
  orgInfraAccountId: '222222222222', homeRegion: 'us-west-2', repositoryName: 'organization' };
const fresh = { ...legacy, importControl: 'automatic-v1' as const };
function template(binding: OrganizationPipelineBinding, importedAccounts = [{ key: 'legacy', accountId: '123456789012', ouName: 'Legacy' }]) {
  return Template.fromStack(new OrganizationPipelineStack(new App(), 'OrganizationPipelineStack', { binding, importedAccounts,
    organizationName: 'example-org', artifactBucketName: organizationArtifactBucketName('example-org') }));
}

test.each([legacy, fresh])('imports read the original source after approval and core reconciliation (%#)', (binding) => {
  const native = template(binding);
  const [pipeline] = Object.values(native.findResources('AWS::CodePipeline::Pipeline'));
  const props = pipeline.Properties;
  expect(props.ExecutionMode).toBe('QUEUED');
  const source = props.Stages.find((stage: any) => stage.Name === 'Source').Actions[0];
  const foundation = props.Stages.find((stage: any) => stage.Name === 'Foundation');
  const approved = foundation.Actions.find((a: any) => a.Name === 'ApproveFoundation');
  const reconcile = foundation.Actions.find((a: any) => a.Name === 'Reconcile');
  const imported = foundation.Actions.find((a: any) => a.Name === 'ImportAccounts');
  expect(approved.RunOrder).toBeLessThan(reconcile.RunOrder);
  expect(reconcile.RunOrder).toBeLessThan(imported.RunOrder);
  expect(imported.InputArtifacts).toEqual(source.OutputArtifacts);
  const iam = JSON.stringify(native.findResources('AWS::IAM::Policy'));
  expect(iam).not.toContain('cloudformation:ActivateOrganizationsAccess');
  expect(iam).not.toContain('lambda:InvokeFunction');
});

test('an empty legacy pipeline is unchanged and fresh control is dormant', () => {
  expect(JSON.stringify(template(legacy, []).toJSON())).not.toContain('OrgForgeImportBuildRole');
  const dormant = JSON.stringify(template(fresh, []).toJSON());
  expect(dormant).toContain('OrgForgeImportBuildRole');
  expect(dormant).not.toContain('"Name":"ImportAccounts"');
});
