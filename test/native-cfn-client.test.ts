import type { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { expect, test } from 'vitest';
import { createNativeCfnClient } from '../lib/bootstrap/native-cfn-client.js';
import { persistManifest, templateFingerprint } from '../lib/inventory/manifest.js';
import { deployTemplate } from '../lib/pipeline/deploy-topology.js';
import { nativeContext } from './fixtures/native-context.js';

test('bootstrap native adapter carries root stack ARN/tags through the real journal deployment boundary', async () => {
  const f = nativeContext(); const root = f.context.inventory.stacks.OrgForgeBootstrapStack;
  const submitted: Record<string, unknown>[] = [];
  const client = { async send(command: any) {
    if (command.constructor.name === 'DescribeStacksCommand') return { Stacks: [{ StackName: root.stackName, StackId: root.stackId, StackStatus: 'UPDATE_COMPLETE',
      Tags: Object.entries(root.tags).map(([Key, Value]) => ({ Key, Value })), Outputs: [] }] };
    if (command.constructor.name === 'CreateChangeSetCommand') submitted.push(command.input);
    return {};
  } } as unknown as CloudFormationClient;
  const cfn = createNativeCfnClient(client, { async waitFor() {} });
  const next = { ...f.context.inventory.manifest, targets: [] };
  await persistManifest({ async read() { return root; }, async deploy(template) {
    await deployTemplate(cfn, { stackName: root.stackName, templateBody: JSON.stringify(template),
      ownership: { installationId: next.installation.installationId, accountId: next.installation.managementAccountId,
        region: next.installation.homeRegion, expectedStackId: root.stackId } });
  } }, templateFingerprint(root.template), next);
  expect(submitted).toHaveLength(1);
  expect(submitted[0].StackName).toBe(root.stackId);
  expect(JSON.parse(submitted[0].TemplateBody as string).Metadata.OrgForgeInventory).toEqual(next);
});

test('native adapter retains caller-aware credential error mapping', async () => {
  const original = new Error('expired synthetic session');
  const cfn = createNativeCfnClient({ async send() { throw original; } } as unknown as CloudFormationClient,
    { mapError: (_error, action) => new Error(`${action}: renew profile fixture`) });
  await expect(cfn.describeStacks({ StackName: 'Root' })).rejects.toThrow(/describe.*profile fixture/);
});
