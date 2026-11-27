import {
  CreateStackCommand, DescribeStacksCommand, GetStackPolicyCommand, type CloudFormationClient,
} from '@aws-sdk/client-cloudformation';
import { isDeepStrictEqual } from 'node:util';
import { createInventoryReader } from '../inventory/cfn-adapter.js';
import type { OwnedStackSnapshot } from '../inventory/types.js';
import { IMPORT_CONTROL_STACK, IMPORT_INSTALLATION_TAG, type ImportBinding } from '../imports/contracts.js';
import { selectImportBootstrapMode } from '../imports/pipeline-gate.js';
import { parsePipelineBinding } from '../infrastructure/pipeline-binding.js';
import { importControlStackPolicy, importControlTemplate } from '../management/org-forge-import-control-stack.js';
import { waitForCloudFormation } from './change-sets.js';

export async function prepareImportControl(input: {
  management: CloudFormationClient;
  pipeline: OwnedStackSnapshot | null;
  pipelineHistoricallyOwned: boolean;
  binding: ImportBinding;
}): Promise<'automatic-v1' | undefined> {
  const { binding, management, pipeline } = input;
  let pipelineClaimsAutomatic = false;
  if (pipeline) {
    if (pipeline.stackName !== 'OrganizationPipelineStack' || pipeline.tags['org-forge:installation'] !== binding.installationId ||
        !pipeline.stackId.startsWith(`arn:aws:cloudformation:${binding.homeRegion}:${binding.orgInfraAccountId}:stack/OrganizationPipelineStack/`)) {
      throw new Error('unowned organization pipeline cannot establish import capability');
    }
    const metadata = pipeline.template.Metadata?.OrgForgePipeline as { binding?: unknown } | undefined;
    if (metadata?.binding) {
      const installed = parsePipelineBinding(metadata.binding);
      if (installed.installationId !== binding.installationId || installed.orgInfraAccountId !== binding.orgInfraAccountId ||
          installed.homeRegion !== binding.homeRegion) throw new Error('installed pipeline binding differs');
      pipelineClaimsAutomatic = installed.importControl === 'automatic-v1';
    }
    if (!pipelineClaimsAutomatic) return undefined;
  }
  const read = createInventoryReader(management).readStack;
  let control = await read(IMPORT_CONTROL_STACK);
  const mode = selectImportBootstrapMode({ controlInstalled: !!control, pipelineInstalled: !!pipeline || input.pipelineHistoricallyOwned, pipelineClaimsAutomatic });
  if (mode === 'legacy') return undefined;
  if (mode === 'install') {
    await management.send(new CreateStackCommand({ StackName: IMPORT_CONTROL_STACK, TemplateBody: JSON.stringify(importControlTemplate(binding)),
      Tags: [{ Key: IMPORT_INSTALLATION_TAG, Value: binding.installationId }], Capabilities: ['CAPABILITY_NAMED_IAM'],
      EnableTerminationProtection: true, StackPolicyBody: JSON.stringify(importControlStackPolicy) }));
    await waitForCloudFormation(management, 'StackCreateComplete', { StackName: IMPORT_CONTROL_STACK });
    control = await read(IMPORT_CONTROL_STACK);
  }
  if (!control || control.stackName !== IMPORT_CONTROL_STACK || control.tags[IMPORT_INSTALLATION_TAG] !== binding.installationId ||
      control.tags['org-forge:installation'] !== undefined || !control.stackId.startsWith(`arn:aws:cloudformation:${binding.homeRegion}:${binding.managementAccountId}:stack/${IMPORT_CONTROL_STACK}/`) ||
      !['CREATE_COMPLETE', 'UPDATE_COMPLETE'].includes(control.status) ||
      !isDeepStrictEqual(control.template.Metadata?.OrgForgeImportControl, { version: 1, binding })) throw new Error('unverified management import control stack');
  const [details, policy] = await Promise.all([
    management.send(new DescribeStacksCommand({ StackName: control.stackId })), management.send(new GetStackPolicyCommand({ StackName: control.stackId })),
  ]);
  if (!details.Stacks?.[0]?.EnableTerminationProtection || details.Stacks[0].RoleARN ||
      !isDeepStrictEqual(JSON.parse(policy.StackPolicyBody ?? '{}'), importControlStackPolicy)) throw new Error('management import control protection differs; require operator review');
  return 'automatic-v1';
}
