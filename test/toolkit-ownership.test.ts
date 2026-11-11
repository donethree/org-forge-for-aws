import { expect, test } from 'vitest';
import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import type { CodePipelineClient } from '@aws-sdk/client-codepipeline';
import { createDeploymentAdapter } from '../lib/pipeline/deployment-adapter.js';
import { platformToolkitSpec } from '../lib/bootstrap/platform-toolkit.js';
import { renderToolkitTemplate } from '../lib/bootstrap/toolkit-template.js';
import type { DeploymentTarget } from '../lib/pipeline/deployment-manifest.js';

test.each(['late-create-collision', 'owned-replacement'])('toolkit adapter preserves original %s ownership rather than authorizing a later read', async (damage) => {
  const installationId = 'org-forge:111111111111:o-example';
  const target: DeploymentTarget = { key: 'bootstrap/222222222222/us-west-2/CDKToolkit', kind: 'bootstrap', accountId: '222222222222', region: 'us-west-2',
    stackName: 'CDKToolkit', action: 'deploy', purpose: 'baseline', updateOwner: 'foundation' };
  const spec = platformToolkitSpec({ target, installationId, orgInfraAccountId: '222222222222' });
  const desired = renderToolkitTemplate(spec);
  let current = { ...structuredClone(desired), Description: 'compatible toolkit appearing after preflight' };
  const original = 'arn:aws:cloudformation:us-west-2:222222222222:stack/CDKToolkit/original';
  const actual = original.replace('/original', '/replacement');
  const writes: string[] = [];
  const cfn = { async send(command: any) {
    const name = command.constructor.name;
    if (name === 'DescribeStacksCommand') return { Stacks: [{ StackName: 'CDKToolkit', StackId: actual, StackStatus: 'UPDATE_COMPLETE',
      Tags: [{ Key: 'org-forge:installation', Value: installationId }], Outputs: [
        { OutputKey: 'BootstrapVersion', OutputValue: '32' },
        { OutputKey: 'BucketName', OutputValue: String(desired.Resources.StagingBucket.Properties!.BucketName) },
        { OutputKey: 'ImageRepositoryName', OutputValue: String(desired.Resources.ContainerAssetsRepository.Properties!.RepositoryName) },
      ] }] };
    if (name === 'GetTemplateCommand') return { TemplateBody: JSON.stringify(current) };
    if (name === 'ListStackResourcesCommand') return { StackResourceSummaries: Object.entries(current.Resources).map(([id, r]) => ({
      LogicalResourceId: id, PhysicalResourceId: String(r.Properties?.RoleName ?? r.Properties?.BucketName ?? r.Properties?.RepositoryName ?? r.Properties?.Name ?? id),
    })) };
    if (['CreateChangeSetCommand', 'ExecuteChangeSetCommand'].includes(name)) writes.push(name);
    if (name === 'ExecuteChangeSetCommand') current = desired as typeof current;
    return {};
  } } as unknown as CloudFormationClient;
  const adapter = createDeploymentAdapter({ managementClient: cfn, managementAccountId: '111111111111', homeRegion: 'us-west-2', installationId,
    toolkitSpec: () => spec, async assumeAccount() { return { cfn, codepipeline: {} as CodePipelineClient }; }, async waitFor() {} });
  await expect(adapter.bootstrapTarget(target, desired, damage === 'late-create-collision', damage === 'late-create-collision' ? null : original))
    .rejects.toThrow(/ownership|identity|collision/i);
  expect(writes).toEqual([]);
});
