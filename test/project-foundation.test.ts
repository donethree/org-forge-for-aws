import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { ProjectFoundationStack } from '../lib/project-delivery/foundation-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryContractDigest } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
import { buildDeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { reconcileTargets } from '../lib/pipeline/reconcile-targets.js';
import { trustAllows } from './fixtures/authorization.js';

function fixture(state: 'active' | 'inactive', projectKey = 'payments') {
  const { contract } = deliveryFixture(projectKey); const c = { ...contract, state };
  const stack = new ProjectFoundationStack(new App(), c.source.foundationStackName, { contract: c });
  const template = Template.fromStack(stack).toJSON();
  return { c, stack, template };
}

test('the foundation stack provisions exactly the protected author identity, retained and revision-tagged', () => {
  const { c, stack, template } = fixture('active');
  expect(stack.account).toBe('333333333333'); expect(stack.region).toBe('us-west-2');
  const digest = deliveryContractDigest(c);
  const n = deliveryNames(c.installationId, c.projectKey);
  const roles = Object.entries(template.Resources).filter(([, r]: any) => r.Type === 'AWS::IAM::Role');
  expect(roles.map(([, r]: any) => r.Properties.RoleName)).toEqual([n.authorRoleName]);
  const policies = Object.entries(template.Resources).filter(([, r]: any) => r.Type === 'AWS::IAM::ManagedPolicy');
  expect(policies.length).toBe(1);
  const author: any = roles[0][1];
  expect(author.Properties.Tags).toContainEqual({ Key: 'org-forge:contract-revision', Value: digest });
  for (const r of Object.values(template.Resources) as any[]) if (r.Type.startsWith('AWS::IAM::')) expect(r.DeletionPolicy).toBe('Retain');
  expect(Buffer.byteLength(JSON.stringify(template))).toBeLessThanOrEqual(51200);
  for (const r of Object.values(template.Resources) as any[]) {
    expect(['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::ECR::Repository']).not.toContain(r.Type);
  }
});

test('protected source author trusts only intended bridge/platform administrators', () => {
  const { c, template } = fixture('active'); const n = deliveryNames(c.installationId, c.projectKey);
  const author: any = Object.values(template.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, c.members.beta.authorBridgeRoleArn!)).toBe(true);
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, `arn:aws:iam::777777777777:role/OrganizationAccountAccessRole`)).toBe(false);
  const inactive = fixture('inactive').template;
  const inactiveAuthor: any = Object.values(inactive.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(inactiveAuthor.Properties.AssumeRolePolicyDocument, c.members.beta.authorBridgeRoleArn!)).toBe(false);
});

test('platform desired targets register only source foundations, not external pipeline/support stacks', () => {
  const f = deliveryFixture();
  const manifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  expect(manifest.targets).toContainEqual(expect.objectContaining({ stackName: f.contract.source.foundationStackName, accountId: '333333333333', purpose: 'project-foundation', projectKey: 'payments', updateOwner: 'foundation' }));
  expect(manifest.targets.some((t) => t.stackName.endsWith('-Pipeline'))).toBe(false);
});

test.each(['RoleName', 'ManagedPolicyName'])('native retention refuses a protected IAM %s replacement rather than orphaning it', (property) => {
  const { c, template } = fixture('active');
  const changed = structuredClone(template);
  const resource: any = Object.values(changed.Resources).find((r: any) => r.Properties?.[property]);
  resource.Properties[property] += '-replacement';
  const target = { key: `member/333333333333/us-west-2/${c.source.foundationStackName}`, kind: 'member' as const, accountId: '333333333333', region: 'us-west-2', stackName: c.source.foundationStackName,
    action: 'deploy' as const, purpose: 'source' as const, projectKey: 'payments', updateOwner: 'foundation' as const };
  expect(() => reconcileTargets({ manifest: { installationId: c.installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: template as CfnTemplate }, freshTemplates: { [target.key]: changed as CfnTemplate } })).toThrow(/identity|migration|retained/i);
});
