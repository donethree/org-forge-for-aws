import {
  DescribeStacksCommand, GetTemplateCommand, ListStackResourcesCommand, ListStacksCommand,
  type CloudFormationClient, type Stack,
} from '@aws-sdk/client-cloudformation';
import { CLOUDTRAIL_ARCHIVE_STACK, CLOUDTRAIL_STACK } from '../cloudtrail/names.js';
import type { CloudTrailNativeStack } from '../cloudtrail/native-deploy.js';
import type { InventoryReader, PendingScpCreate } from './read-inventory.js';
import type { CfnTemplate, OwnedStackSnapshot } from './types.js';

type Sender = Pick<CloudFormationClient, 'send'>;

async function describe(client: Sender, name: string) {
  try {
    return (await client.send(new DescribeStacksCommand({ StackName: name }))).Stacks?.[0] ?? null;
  } catch (error) {
    if (error instanceof Error && error.name === 'ValidationError' && /does not exist/i.test(error.message)) return null;
    throw error;
  }
}

/** Reads the Original body and physical mappings of a described stack; caller proves ownership. */
export async function readStackEvidence(client: Sender, name: string, stack: Stack): Promise<OwnedStackSnapshot> {
  if (!stack.StackId || !stack.StackName || !stack.StackStatus) throw new Error(`incomplete native stack identity: ${name}`);
  const out = await client.send(new GetTemplateCommand({ StackName: stack.StackId, TemplateStage: 'Original' }));
  if (!out.TemplateBody) throw new Error(`missing native template: ${name}`);
  const template: CfnTemplate = JSON.parse(out.TemplateBody);
  if (!template.Resources || typeof template.Resources !== 'object' || Array.isArray(template.Resources)) {
    throw new Error(`invalid native resource template: ${name}`);
  }
  const physicalIds: Record<string, string> = {};
  let token: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await client.send(new ListStackResourcesCommand({ StackName: stack.StackId, ...(token ? { NextToken: token } : {}) }));
    for (const resource of page.StackResourceSummaries ?? []) {
      if (resource.LogicalResourceId && resource.PhysicalResourceId) {
        if (physicalIds[resource.LogicalResourceId]) throw new Error(`duplicate native resource: ${name}/${resource.LogicalResourceId}`);
        physicalIds[resource.LogicalResourceId] = resource.PhysicalResourceId;
      }
    }
    token = nextPage(page.NextToken, seen);
  } while (token);
  return {
    stackName: stack.StackName, stackId: stack.StackId, status: stack.StackStatus, template, physicalIds,
    outputs: Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? ''])),
    tags: Object.fromEntries((stack.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])),
  };
}

/** Dedicated read: a CREATE review can have no applied template, resources, or tags yet. */
export async function readCloudTrailStack(client: Sender, nameOrId: string): Promise<CloudTrailNativeStack | null> {
  const expected = [CLOUDTRAIL_ARCHIVE_STACK, CLOUDTRAIL_STACK].find(name => nameOrId === name ||
    nameOrId.split(':', 6)[5]?.startsWith(`stack/${name}/`));
  if (!expected) throw new Error('dedicated CloudTrail stack identity required');
  const stack = await describe(client, nameOrId);
  if (!stack) return null;
  const { StackId: stackId, StackName: stackName, StackStatus: status, RoleARN: roleArn } = stack;
  if (!stackId || !status || stackName !== expected || (nameOrId !== expected && stackId !== nameOrId)) {
    throw new Error(`CloudTrail ${expected}: native stack identity mismatch; operator recovery required`);
  }
  if (roleArn !== undefined) throw new Error(`CloudTrail ${expected}: unexpected CloudFormation RoleARN; operator recovery required`);
  if (['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(status)) return readStackEvidence(client, nameOrId, stack);
  return { stackId, stackName, status, tags: Object.fromEntries((stack.Tags ?? []).map(t => [t.Key ?? '', t.Value ?? ''])) };
}

function nextPage(token: string | undefined, seen: Set<string>): string | undefined {
  if (token && seen.has(token)) throw new Error('CloudFormation repeated pagination token: refusing incomplete inventory');
  if (token) seen.add(token);
  return token;
}

export function createInventoryReader(client: Sender,
  verifyScpCreateReview?: (intent: PendingScpCreate, stackId: string) => Promise<void>): InventoryReader {
  return {
    async readStack(name, pendingScpCreate): Promise<OwnedStackSnapshot | null> {
      const stack = await describe(client, name);
      if (!stack) return null;
      if (!stack.StackId || !stack.StackName || !stack.StackStatus) throw new Error(`incomplete native stack identity: ${name}`);
      if (stack.StackStatus === 'REVIEW_IN_PROGRESS' && pendingScpCreate?.name === name && stack.StackName === name && verifyScpCreateReview) {
        await verifyScpCreateReview(pendingScpCreate, stack.StackId);
        return null;
      }
      return readStackEvidence(client, name, stack);
    },
    async listOwnedStackNames(installationId) {
      const names: string[] = [];
      let token: string | undefined;
      const seen = new Set<string>();
      do {
        const page = await client.send(new ListStacksCommand(token ? { NextToken: token } : {}));
        for (const summary of page.StackSummaries ?? []) {
          // Management inventory is confined to our namespace; the execution
          // role deliberately cannot DescribeStacks on arbitrary workloads.
          // A matching name is only a candidate: the installation tag below
          // still has to prove ownership.
          if (!summary.StackName?.startsWith('OrgForge') || summary.StackName === CLOUDTRAIL_STACK || summary.StackStatus === 'DELETE_COMPLETE') continue;
          const stack = await describe(client, summary.StackId ?? summary.StackName);
          if (stack?.Tags?.some((t) => t.Key === 'org-forge:installation' && t.Value === installationId)) names.push(summary.StackName);
        }
        token = nextPage(page.NextToken, seen);
      } while (token);
      return [...new Set(names)].sort();
    },
  };
}
