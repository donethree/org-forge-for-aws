import type { OwnedStackSnapshot } from '../../lib/inventory/types.js';
import { permissionSetOutputKey } from '../../lib/access/permission-set-outputs.js';

export const instanceArn = 'arn:aws:sso:::instance/ssoins-1234567890123456';
export const diagnosticsArn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-2222222222222222';
export const adminArn = 'arn:aws:sso:::permissionSet/ssoins-1234567890123456/ps-1111111111111111';
export function ownerFixture(diagnostics = true): OwnedStackSnapshot {
  const names = ['OrganizationAdmin', ...(diagnostics ? ['OrgForgeDiagnostics'] : [])];
  return { stackName: 'OrgForgeAccessOwnershipStack',
    stackId: 'arn:aws:cloudformation:us-west-2:111111111111:stack/OrgForgeAccessOwnershipStack/fixture',
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' },
    outputs: Object.fromEntries(names.map((n) => [permissionSetOutputKey(n), n === 'OrganizationAdmin' ? adminArn : diagnosticsArn])),
    physicalIds: {}, template: { Resources: Object.fromEntries(names.map((n) => [n, { Type: 'AWS::SSO::PermissionSet',
      Properties: { Name: n, InstanceArn: instanceArn, SessionDuration: 'PT1H', InlinePolicy: { Version: '2012-10-17', Statement: [] } } }])),
    Outputs: Object.fromEntries(names.map((n) => [permissionSetOutputKey(n), { Value: { 'Fn::GetAtt': [n, 'PermissionSetArn'] } }])) } };
}

export function pipelineFixture(): OwnedStackSnapshot {
  return { stackName: 'OrganizationPipelineStack',
    stackId: 'arn:aws:cloudformation:us-west-2:222222222222:stack/OrganizationPipelineStack/fixture',
    status: 'UPDATE_COMPLETE', tags: { 'org-forge:installation': 'org-forge:111111111111:o-example' },
    outputs: {}, physicalIds: { Pipeline: 'OrgForgeOrganizationPipeline', Synth: 'InstalledSynth', Reconcile: 'InstalledReconcile', Update: 'InstalledUpdate' },
    template: { Resources: {
      Pipeline: { Type: 'AWS::CodePipeline::Pipeline', Properties: { Name: 'OrgForgeOrganizationPipeline' } },
      Synth: { Type: 'AWS::CodeBuild::Project' }, Reconcile: { Type: 'AWS::CodeBuild::Project' },
      Update: { Type: 'AWS::CodeBuild::Project', Properties: { LogsConfig: { CloudWatchLogs: { Status: 'ENABLED', GroupName: '/custom/update' } } } },
    } } };
}
