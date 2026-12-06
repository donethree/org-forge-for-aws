import { App } from 'aws-cdk-lib';
import { CfnRole, CfnManagedPolicy } from 'aws-cdk-lib/aws-iam';
import { expect, test } from 'vitest';
import { ProjectFoundationStack } from '../lib/project-delivery/foundation-stack.js';
import { deliveryFixture } from './fixtures/delivery.js';
import { deliveryContractDigest } from '../lib/project-delivery/contract.js';
import { deliveryNames } from '../lib/project-delivery/names.js';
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
  expect(JSON.stringify(stack.resolve(roles[0].tags.renderTags()))).toContain(digest);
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

test.each(['RoleName', 'ManagedPolicyName'])('native retention refuses a protected IAM %s replacement rather than orphaning it', (property) => {  const { c, template } = fixture('active');
  const changed = structuredClone(template);
  const resource: any = Object.values(changed.Resources).find((r: any) => r.Properties?.[property]);
  resource.Properties[property] += '-replacement';
  const target = { key: `member/333333333333/us-west-2/${c.source.foundationStackName}`, kind: 'member' as const, accountId: '333333333333', region: 'us-west-2', stackName: c.source.foundationStackName,
    action: 'deploy' as const, purpose: 'source' as const, projectKey: 'payments', updateOwner: 'foundation' as const };
  expect(() => reconcileTargets({ manifest: { installationId: c.installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: template as CfnTemplate }, freshTemplates: { [target.key]: changed as CfnTemplate } })).toThrow(/identity|migration|retained/i);
});

test('the explicit dormant foundation template removes trust without changing retained role identity', () => {
  const { c, template } = fixture('active');
  const { foundationStackName: stackName, accountId, homeRegion: region } = c.source;
  const target = { key: `member/${accountId}/${region}/${stackName}`, kind: 'member' as const, accountId, region, stackName,
    action: 'deactivate' as const, purpose: 'project-foundation' as const, projectKey: c.projectKey, updateOwner: 'foundation' as const };
  const [plan] = reconcileTargets({ manifest: { installationId: c.installationId, identityWork: 'none', targets: [target] },
    previousTemplates: { [target.key]: template }, freshTemplates: {} });
  const dormantTemplate = plan.template!;
  const n = deliveryNames(c.installationId, c.projectKey);
  const author: any = Object.values(dormantTemplate.Resources).find((r: any) => r.Properties?.RoleName === n.authorRoleName);
  expect(author.DeletionPolicy).toBe('Retain');
  expect(trustAllows(author.Properties.AssumeRolePolicyDocument, c.members.beta.authorBridgeRoleArn!)).toBe(false);
  const policy: any = Object.values(dormantTemplate.Resources).find((r: any) => r.Type === 'AWS::IAM::ManagedPolicy');
  expect(JSON.stringify(policy.Properties.PolicyDocument)).toContain('"Effect":"Deny"');
});
