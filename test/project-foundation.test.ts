import { App } from 'aws-cdk-lib';
import { CfnRole, CfnManagedPolicy } from 'aws-cdk-lib/aws-iam';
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
  const stack = new ProjectFoundationStack(new App({ autoSynth: false }), c.source.foundationStackName, { contract: c });
  const names = deliveryNames(c.installationId, c.projectKey);
  const trust = { Statement: [{ Effect: state === 'active' ? 'Allow' : 'Deny', Action: 'sts:AssumeRole', Principal: { AWS: c.members.beta.authorBridgeRoleArn! } }] };
  const template: CfnTemplate = { Resources: {
    Author: { Type: 'AWS::IAM::Role', DeletionPolicy: 'Retain', Properties: { RoleName: names.authorRoleName, AssumeRolePolicyDocument: trust } },
    Deployment: { Type: 'AWS::IAM::Role', DeletionPolicy: 'Retain', Properties: { RoleName: names.sourceDeploymentRoleName, AssumeRolePolicyDocument: trust } },
    AuthorPolicy: { Type: 'AWS::IAM::ManagedPolicy', DeletionPolicy: 'Retain', Properties: { ManagedPolicyName: `${names.protectedPrefix}AuthorPolicy`, PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'codecommit:GitPull', Resource: c.repository.arn }] } } },
  } };
  return { c, stack, template };
}

test('the foundation provisions separate retained, revision-tagged author and deployment identities', () => {
  const { c, stack } = fixture('active');
  expect(stack.account).toBe('333333333333'); expect(stack.region).toBe('us-west-2');
  const digest = deliveryContractDigest(c);
  const n = deliveryNames(c.installationId, c.projectKey);
  const roles = stack.node.findAll().filter((node): node is CfnRole => node instanceof CfnRole);
  expect(roles.map((r) => r.roleName)).toEqual([n.authorRoleName, n.sourceDeploymentRoleName]);
  const policies = stack.node.findAll().filter((node): node is CfnManagedPolicy => node instanceof CfnManagedPolicy);
  expect(policies.length).toBe(2);
  expect(JSON.stringify(stack.resolve(roles[0].tags.renderTags())))).toContain(digest);
  for (const resource of [...roles, ...policies]) expect(resource.cfnOptions.deletionPolicy).toBe('Retain');
  expect(stack.node.findAll().some((node: any) => ['AWS::CodePipeline::Pipeline', 'AWS::CodeBuild::Project', 'AWS::ECR::Repository'].includes(node.cfnResourceType))).toBe(false);
});

test('protected source author trusts only intended bridge/platform administrators', () => {
  const { c, stack } = fixture('active'); const n = deliveryNames(c.installationId, c.projectKey);
  const author = stack.node.findAll().find((node): node is CfnRole => node instanceof CfnRole && node.roleName === n.authorRoleName)!;
  expect(trustAllows(stack.resolve(author.assumeRolePolicyDocument), c.members.beta.authorBridgeRoleArn!)).toBe(true);
  expect(trustAllows(stack.resolve(author.assumeRolePolicyDocument), `arn:aws:iam::777777777777:role/OrganizationAccountAccessRole`)).toBe(false);
  const inactive = fixture('inactive').stack;
  const inactiveAuthor = inactive.node.findAll().find((node): node is CfnRole => node instanceof CfnRole && node.roleName === n.authorRoleName)!;
  expect(trustAllows(inactive.resolve(inactiveAuthor.assumeRolePolicyDocument), c.members.beta.authorBridgeRoleArn!)).toBe(false);
});

test('platform desired targets register only source foundations, not external pipeline/support stacks', () => {
  const f = deliveryFixture();
  const manifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  expect(manifest.targets).toContainEqual(expect.objectContaining({ stackName: f.contract.source.foundationStackName, accountId: '333333333333', purpose: 'project-foundation', projectKey: 'payments', updateOwner: 'foundation' }));
  expect(manifest.targets.some((t) => t.stackName.endsWith('-Pipeline'))).toBe(false);
});

test.each(['RoleName', 'ManagedPolicyName'])('native retention refuses a protected IAM %s replacement rather than orphaning it', (property) => {  const { c, template } = fixture('active');
  const changed = structuredClone(template);
  const resource: any = Object.values(changed.Resources).find((r: any) => r.Properties?.[property]);
  resource.Properties[property] += '-replacement';
  const target = { key: `member/333333333333/us-west-2/${c.source.foundationStackName}`, kind: 'member' as const, accountId: '333333333333', region: 'us-west-2', stackName: c.source.foundationStackName,
    action: 'deploy' as const, purpose: 'source' as const, projectKey: 'payments', updateOwner: 'foundation' as const };
  expect(() => reconcileTargets({ manifest: { installationId: c.installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: template as CfnTemplate }, freshTemplates: { [target.key]: changed as CfnTemplate } })).toThrow(/identity|migration|retained/i);
});

test('disabling delivery deactivates the retained foundation instead of preserving active author access', () => {
  const f = deliveryFixture();
  const activeManifest = buildDeploymentManifest({ config: f.config, context: f.context, previous: [] });
  const activeTarget = activeManifest.targets.find((t) => t.purpose === 'project-foundation')!;
  const active = fixture('active').template;
  const disabled = structuredClone(f.config) as typeof f.config;
  disabled.projects[0].delivery.enabled = false;
  const next = buildDeploymentManifest({ config: disabled, context: f.context, previous: activeManifest.targets });
  const target = next.targets.find((t) => t.key === activeTarget.key)!;
  expect(target.action).toBe('deactivate');
  const bridgeTargets = next.targets.filter((t) => t.purpose === 'author-bridge');
  expect(bridgeTargets.length).toBeGreaterThan(0);
  for (const bridge of bridgeTargets) expect(bridge.action).toBe('deactivate');
  const [plan] = reconcileTargets({ manifest: { ...next, targets: [target] }, previousTemplates: { [target.key]: active as CfnTemplate }, freshTemplates: {} });
  const dormantTemplate = plan.template!;
  const n = deliveryNames(f.contract.installationId, f.contract.projectKey);
  const author: any = Object.values(dormantTemplate.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, f.contract.members.beta.authorBridgeRoleArn!)).toBe(false);
  const policy: any = Object.values(dormantTemplate.Resources).find((r: any) => r.Type === 'AWS::IAM::ManagedPolicy');
  expect(JSON.stringify(policy.Properties.PolicyDocument)).toContain('"Effect":"Deny"');
  const reenabled = buildDeploymentManifest({ config: f.config, context: f.context, previous: next.targets });
  const revivedTarget = reenabled.targets.find((t) => t.key === activeTarget.key)!;
  expect(revivedTarget.action).toBe('deploy');
  const [revived] = reconcileTargets({ manifest: { ...reenabled, targets: [revivedTarget] },
    previousTemplates: { [activeTarget.key]: dormantTemplate as CfnTemplate }, freshTemplates: { [activeTarget.key]: active as CfnTemplate } });
  const revivedAuthor: any = Object.values(revived.template!.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(trustAllows(revivedAuthor.Properties.AssumeRolePolicyDocument, f.contract.members.beta.authorBridgeRoleArn!)).toBe(true);
});
