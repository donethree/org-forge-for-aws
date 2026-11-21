import { CloudFormationClient, DescribeStacksCommand, GetTemplateCommand, ListStackResourcesCommand, ListStacksCommand } from '@aws-sdk/client-cloudformation';
import { parse as parseYaml } from 'yaml';
import type { CfnTemplate, OwnedStackSnapshot } from '../../lib/inventory/types.js';

export interface StackReader { readStack(name: string): Promise<OwnedStackSnapshot | null>; listOwnedStackNames(installationId: string): Promise<string[]> }
export function createStackReader(client: CloudFormationClient): StackReader {
  const describe = async (name: string) => {
    try { return (await client.send(new DescribeStacksCommand({ StackName: name }))).Stacks?.[0]; }
    catch (error) { if (error instanceof Error && error.name === 'ValidationError' && /does not exist/i.test(error.message)) return undefined; throw error; }
  };
  return {
    async readStack(name) {
      const stack = await describe(name); if (!stack) return null;
      if (!stack.StackName || !stack.StackId || !stack.StackStatus) throw new Error('incomplete native stack coordinates');
      const out = await client.send(new GetTemplateCommand({ StackName: stack.StackId, TemplateStage: 'Original' }));
      if (!out.TemplateBody) throw new Error('missing native stack template');
      const template = (out.TemplateBody.trimStart().startsWith('{') ? JSON.parse(out.TemplateBody) : parseYaml(out.TemplateBody)) as CfnTemplate;
      if (!template || !template.Resources || typeof template.Resources !== 'object' || Array.isArray(template.Resources)) throw new Error('invalid native stack resources');
      const physicalIds: Record<string, string> = {}; const seen = new Set<string>(); let token: string | undefined;
      do {
        const page = await client.send(new ListStackResourcesCommand({ StackName: stack.StackId, NextToken: token }));
        for (const item of page.StackResourceSummaries ?? []) if (item.LogicalResourceId && item.PhysicalResourceId) {
          if (Object.hasOwn(physicalIds, item.LogicalResourceId)) throw new Error('duplicate native physical resource');
          physicalIds[item.LogicalResourceId] = item.PhysicalResourceId;
        }
        token = page.NextToken; if (token && seen.has(token)) throw new Error('repeated native resource pagination token'); if (token) seen.add(token);
      } while (token);
      return { stackName: stack.StackName, stackId: stack.StackId, status: stack.StackStatus, template, physicalIds,
        outputs: Object.fromEntries((stack.Outputs ?? []).map((o) => [o.OutputKey ?? '', o.OutputValue ?? ''])),
        tags: Object.fromEntries((stack.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])) };
    },
    async listOwnedStackNames(installationId) {
      const names: string[] = []; const seen = new Set<string>(); let token: string | undefined;
      do {
        const page = await client.send(new ListStacksCommand({ NextToken: token }));
        for (const item of page.StackSummaries ?? []) if (item.StackName?.startsWith('OrgForge') && item.StackStatus !== 'DELETE_COMPLETE') {
          const stack = await describe(item.StackId ?? item.StackName);
          if (stack?.Tags?.some((t) => t.Key === 'org-forge:installation' && t.Value === installationId)) names.push(item.StackName);
        }
        token = page.NextToken; if (token && seen.has(token)) throw new Error('repeated native stack pagination token'); if (token) seen.add(token);
      } while (token);
      return [...new Set(names)].sort();
    },
  };
}
