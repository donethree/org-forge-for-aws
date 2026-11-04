import { isDeepStrictEqual } from 'node:util';
import type { CfnResource, CfnTemplate } from '../inventory/types.js';
import type { DeploymentManifest, DeploymentTarget } from './deployment-manifest.js';
import { deploymentTargetSchema } from './deployment-target.js';

const deny = () => ({ Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: '*', Resource: '*' }] });

function dormant(resource: CfnResource): CfnResource {
  const result = structuredClone(resource);
  const props = result.Properties ??= {};
  if (result.Type === 'AWS::Events::Rule') props.State = 'DISABLED';
  if (result.Type === 'AWS::CodePipeline::Pipeline') {
    props.DisableInboundStageTransitions = ((props.Stages ?? []) as { Name: string }[]).filter((s) => s.Name !== 'Source')
      .map((s) => ({ StageName: s.Name, Reason: 'Inactive org-forge target; reenable through the organization manifest' }));
  }
  if (result.Type === 'AWS::IAM::Role') {
    props.AssumeRolePolicyDocument = { Version: '2012-10-17', Statement: [{ Effect: 'Deny', Action: 'sts:AssumeRole', Principal: { AWS: '*' } }] };
    if (Array.isArray(props.Policies)) props.Policies = (props.Policies as Record<string, unknown>[]).map((p) => ({ ...p, PolicyDocument: deny() }));
  }
  if (result.Type === 'AWS::IAM::Policy') props.PolicyDocument = deny();
  if (result.Type === 'AWS::IAM::ManagedPolicy') props.PolicyDocument = deny();
  return result;
}

function references(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(references);
  if (!value || typeof value !== 'object') return [];
  const object = value as Record<string, unknown>;
  const result: string[] = [];
  if (typeof object.Ref === 'string') result.push(object.Ref);
  const getAtt = object['Fn::GetAtt'];
  if (typeof getAtt === 'string') result.push(getAtt.split('.')[0]);
  if (Array.isArray(getAtt) && typeof getAtt[0] === 'string') result.push(getAtt[0]);
  if (typeof object.DependsOn === 'string') result.push(object.DependsOn);
  if (Array.isArray(object.DependsOn)) result.push(...object.DependsOn as string[]);
  const sub = object['Fn::Sub'];
  const text = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  const local = Array.isArray(sub) && sub[1] && typeof sub[1] === 'object' ? Object.keys(sub[1]) : [];
  if (typeof text === 'string') for (const match of text.matchAll(/\$\{([^}]+)\}/g)) {
    const name = match[1].split('.')[0];
    if (!name.startsWith('!') && !local.includes(name)) result.push(name);
  }
  return [...result, ...Object.values(object).flatMap(references)].filter((r) => !r.startsWith('AWS::'));
}

function mergeRetained(previous: CfnTemplate, fresh: CfnTemplate): CfnTemplate {
  const next = structuredClone(fresh);
  const copying = new Set<string>();
  const copied = new Set<string>();
  const keep = (id: string): void => {
    if (next.Resources[id] || copied.has(id)) return;
    if (copying.has(id)) throw new Error(`cyclic retained resource dependency ${id}`);
    const resource = previous.Resources[id];
    if (!resource) {
      const parameter = (previous.Parameters as Record<string, unknown> | undefined)?.[id];
      if (parameter) {
        next.Parameters = { ...(next.Parameters as object ?? {}), [id]: structuredClone(parameter) }; return;
      }
      throw new Error(`missing retained resource dependency ${id}: inspect native ownership`);
    }
    copying.add(id);
    for (const dependency of references(resource)) keep(dependency);
    next.Resources[id] = dormant(resource);
    copying.delete(id); copied.add(id);
  };
  for (const [id, old] of Object.entries(previous.Resources)) {
    const current = next.Resources[id];
    if (old.DeletionPolicy === 'Retain' && current) {
      const nameKey: Record<string, string> = { 'AWS::S3::Bucket': 'BucketName', 'AWS::CodeCommit::Repository': 'RepositoryName',
        'AWS::ECR::Repository': 'RepositoryName', 'AWS::CodePipeline::Pipeline': 'Name', 'AWS::Route53::HostedZone': 'Name',
        'AWS::IAM::Role': 'RoleName', 'AWS::IAM::ManagedPolicy': 'ManagedPolicyName' };
      const property = nameKey[old.Type];
      if (current.Type !== old.Type || property && !isDeepStrictEqual(old.Properties?.[property], current.Properties?.[property])) {
        throw new Error(`retained resource identity changed: ${id}; explicit migration is required, never orphan and recreate`);
      }
    }
    if (!current && (old.DeletionPolicy === 'Retain' || ['AWS::IAM::Role', 'AWS::IAM::Policy', 'AWS::Events::Rule'].includes(old.Type))) keep(id);
  }
  // Preserve ID/URI exports for resources still owned in the merged template.
  for (const [id, output] of Object.entries(previous.Outputs ?? {})) {
    if (!next.Outputs?.[id] && references(output).every((ref) => next.Resources[ref] || (next.Parameters as Record<string, unknown> | undefined)?.[ref])) {
      next.Outputs = { ...next.Outputs, [id]: structuredClone(output) };
    }
  }
  return next;
}

export function reconcileTargets(input: { manifest: DeploymentManifest; previousTemplates: Record<string, CfnTemplate>;
  freshTemplates: Record<string, CfnTemplate> }): { target: DeploymentTarget; template?: CfnTemplate }[] {
  return input.manifest.targets.map((raw) => {
    const target = deploymentTargetSchema.parse(raw);
    const previous = input.previousTemplates[target.key];
    if (target.action === 'delete') {
      if (previous && Object.values(previous.Resources).some((r) => !['AWS::SSO::Assignment', 'AWS::CDK::Metadata'].includes(r.Type))) {
        throw new Error(`assignment-only deletion target ${target.key} contains other owned resources`);
      }
      return { target };
    }
    if (target.action === 'preserve' || target.action === 'deactivate') {
      if (!previous) throw new Error(`missing prior owned template ${target.key}: recovery required`);
      if (target.action === 'preserve') return { target, template: structuredClone(previous) };
      if (['inventory', 'identity-resources', 'assignments'].includes(target.purpose)) throw new Error(`unsafe deactivation purpose ${target.purpose}`);
      return { target, template: { ...structuredClone(previous), Resources: Object.fromEntries(Object.entries(previous.Resources).map(([id, resource]) => [id, dormant(resource)])) } };
    }
    const fresh = input.freshTemplates[target.key];
    if (!fresh) throw new Error(`missing synthesized native target template: ${target.key}`);
    if (!Object.keys(fresh.Resources ?? {}).length) {
      if (previous) throw new Error(`empty template would erase ${target.key}: use explicit deactivation instead`);
      return { target };
    }
    return { target, template: previous ? mergeRetained(previous, fresh) : structuredClone(fresh) };
  });
}

export async function deleteAssignmentStack(deps: { delete: (name: string) => Promise<void>; waitDeleted: (name: string) => Promise<void> }, target: DeploymentTarget): Promise<void> {
  const parsed = deploymentTargetSchema.parse(target);
  if (parsed.action !== 'delete' || parsed.purpose !== 'assignments') throw new Error('only explicit assignment-only stack deletion is allowed');
  await deps.delete(parsed.stackName);
  await deps.waitDeleted(parsed.stackName);
}
