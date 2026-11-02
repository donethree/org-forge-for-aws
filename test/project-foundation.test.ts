import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ProjectFoundationStack } from '../lib/project-delivery/foundation-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryContractDigest, readDeliveryContract } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { reconcileTargets } from '../lib/pipeline/reconcile-targets.js';
import { trustAllows } from './fixtures/authorization.js';

function fixture(state: 'pending' | 'ready' | 'inactive', projectKey = 'payments') {
  const { contract } = deliveryFixture(projectKey); const c = { ...contract, state };
  const stack = new ProjectFoundationStack(new App(), c.source.foundationStackName, { contract: c });
  const template = Template.fromStack(stack).toJSON();
  return { c, stack, template };
}

test('native foundation publication changes its real author revision tag and outputs without changing retained IAM identities', async () => {
  const templates = [];
  for (const state of ['pending', 'ready', 'inactive'] as const) {
    const { c, stack, template } = fixture(state); templates.push(template);
    expect(stack.account).toBe('333333333333'); expect(stack.region).toBe('us-west-2');
    expect(JSON.parse(template.Outputs.OrgForgeDeliveryContract.Value)).toEqual(c);
    const digest = deliveryContractDigest(c);
    expect(template.Outputs.OrgForgeDeliveryContractDigest.Value).toBe(digest);
    const author = Object.entries(template.Resources).find(([, r]: any) => r.Properties?.RoleName === deliveryNames(c.installationId, c.projectKey).authorRoleName)! as [string, any];
    expect(author[1].Properties.Tags).toContainEqual({ Key: 'org-forge:contract-revision', Value: digest });
    const physicalIds = Object.fromEntries(Object.entries(template.Resources).filter(([, r]: any) => r.Type === 'AWS::IAM::Role').map(([id, r]: any) => [id, r.Properties.RoleName]));
    const target = { installationId: c.installationId, projectKey: c.projectKey, accountId: stack.account, region: stack.region, stackName: stack.stackName };
    const native = { stackName: stack.stackName, stackId: `arn:aws:cloudformation:us-west-2:333333333333:stack/${stack.stackName}/fixture`, status: 'UPDATE_COMPLETE', template: template as CfnTemplate,
      outputs: Object.fromEntries(Object.entries(template.Outputs).map(([id, o]: any) => [id, String(o.Value)])), physicalIds,
      tags: { 'org-forge:installation': c.installationId, 'org-forge:project': c.projectKey } };
    expect(await readDeliveryContract({ target, async readStack() { return native; } })).toEqual(c);
    for (const r of Object.values(template.Resources) as any[]) if (r.Type.startsWith('AWS::IAM::')) expect(r.DeletionPolicy).toBe('Retain');
  }
  const identities = (t: any) => Object.entries(t.Resources).filter(([, r]: any) => r.Type === 'AWS::IAM::Role' || r.Properties?.ManagedPolicyName?.endsWith('-Boundary'))
    .map(([id, r]: any) => [id, r.Properties?.RoleName ?? r.Properties?.ManagedPolicyName]);
  expect(identities(templates[0])).toEqual(identities(templates[1]));
  expect(identities(templates[1])).toEqual(identities(templates[2]));
});

test('two multi-region foundations fit native body/IAM quotas and never contain a project pipeline, build job or foreign identities', () => {
  for (const key of ['payments', 'other']) {
    const { c, template } = fixture('pending', key);
    const foreign = deliveryNames(c.installationId, key === 'payments' ? 'other' : 'payments');
    expect(JSON.stringify(template)).not.toContain(foreign.protectedPrefix);
    expect(Buffer.byteLength(JSON.stringify(template))).toBeLessThanOrEqual(51200);
    for (const r of Object.values(template.Resources) as any[]) {
      expect(['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::ECR::Repository']).not.toContain(r.Type);
      if (r.Type === 'AWS::IAM::ManagedPolicy') expect(JSON.stringify(r.Properties.PolicyDocument).length).toBeLessThanOrEqual(6144);
    }
  }
});

test('protected source author trusts only intended bridge/platform administrators; initializer is not an author', () => {
  const { c, template } = fixture('ready'); const n = deliveryNames(c.installationId, c.projectKey);
  const author: any = Object.values(template.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, c.members.beta.authorBridgeRoleArn!)).toBe(true);
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, `arn:aws:iam::333333333333:role/${n.initializerRoleName}`)).toBe(false);
  const inactive = fixture('inactive').template;
  const inactiveAuthor: any = Object.values(inactive.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(inactiveAuthor.Properties.AssumeRolePolicyDocument, c.members.beta.authorBridgeRoleArn!)).toBe(false);
});

test('platform desired targets register only source foundations, not external pipeline/support stacks', () => {
  const f = deliveryFixture();
  const manifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  expect(manifest.targets).toContainEqual(expect.objectContaining({ stackName: f.contract.source.foundationStackName, accountId: '333333333333', purpose: 'project-foundation', projectKey: 'payments', updateOwner: 'foundation' }));
  expect(manifest.targets.some((t) => t.stackName === f.contract.pipeline.stackName)).toBe(false);
});

test.each(['RoleName', 'ManagedPolicyName'])('native retention refuses a protected IAM %s replacement rather than orphaning it', (property) => {
  const { c, template } = fixture('ready');
  const changed = structuredClone(template);
  const resource: any = Object.values(changed.Resources).find((r: any) => r.Properties?.[property]);
  resource.Properties[property] += '-replacement';
  const target = { key: `member/333333333333/us-west-2/${c.source.foundationStackName}`, kind: 'member' as const, accountId: '333333333333', region: 'us-west-2', stackName: c.source.foundationStackName,
    action: 'deploy' as const, purpose: 'source' as const, projectKey: 'payments', updateOwner: 'foundation' as const };
  expect(() => reconcileTargets({ manifest: { installationId: c.installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: template as CfnTemplate }, freshTemplates: { [target.key]: changed as CfnTemplate } })).toThrow(/identity|migration|retained/i);
});
