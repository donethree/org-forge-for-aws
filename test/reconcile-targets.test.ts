import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { expect, test } from 'vitest';
import { reconcileTargets, deleteAssignmentStack } from '../lib/pipeline/reconcile-targets.js';
import type { DeploymentTarget, DeploymentManifest } from '../lib/pipeline/deployment-manifest.js';
import type { CfnTemplate } from '../lib/inventory/types.js';
import { MemberBaselineStack } from '../lib/members/member-baseline-stack.js';
import { AppReposStack } from '../lib/source/app-repos-stack.js';

function target(stackName: string, purpose: DeploymentTarget['purpose'], action: DeploymentTarget['action'] = 'deploy'): DeploymentTarget {
  const kind = stackName === 'OrgForgeAccessAssignmentsStack' ? 'management' : 'member';
  const accountId = kind === 'management' ? '111111111111' : '222222222222';
  return { key: `${kind}/${accountId}/us-west-2/${stackName}`, kind, accountId, region: 'us-west-2', stackName, purpose, action, updateOwner: 'foundation' };
}
function manifest(...targets: DeploymentTarget[]): DeploymentManifest {
  return { installationId: 'org-forge:111111111111:o-example', identityWork: 'none', targets };
}
function template(stack: any): CfnTemplate {
  const json = Template.fromStack(stack).toJSON(); return { ...json, Resources: json.Resources };
}
function app() { return new App({ context: { '@aws-cdk/core:versionReporting': false } }); }

test('identity off preserves reusable ownership byte-for-byte and deletes/waits only assignment-only stacks', async () => {
  const owned = target('OrgForgeAccessStack', 'identity-resources', 'preserve');
  const assignments = target('OrgForgeAccessAssignmentsStack', 'assignments', 'delete');
  const member = target('OrgForgeAccessMemberAssignmentsStack', 'assignments', 'delete');
  const previous: CfnTemplate = { Resources: { Group: { Type: 'AWS::IdentityStore::Group' }, Set: { Type: 'AWS::SSO::PermissionSet' } } };
  const result = reconcileTargets({ manifest: manifest(owned, assignments, member), previousTemplates: { [owned.key]: previous }, freshTemplates: {} });
  expect(result.find((r) => r.target.key === owned.key)?.template).toEqual(previous);
  const calls: string[] = [];
  const deps = { async delete(name: string) { calls.push(`delete:${name}`); }, async waitDeleted(name: string) { calls.push(`wait:${name}`); } };
  await deleteAssignmentStack(deps, assignments); await deleteAssignmentStack(deps, member);
  expect(calls).toEqual(['delete:OrgForgeAccessAssignmentsStack', 'wait:OrgForgeAccessAssignmentsStack',
    'delete:OrgForgeAccessMemberAssignmentsStack', 'wait:OrgForgeAccessMemberAssignmentsStack']);
  await expect(deleteAssignmentStack(deps, { ...assignments, stackName: 'OrgForgeBootstrapStack', purpose: 'inventory' })).rejects.toThrow();
  expect(calls).toHaveLength(4);
});

test('inactive platform member access keeps role identity but disables trust and permissions', () => {
  const previous = template(new MemberBaselineStack(app(), 'Baseline', { initializationMode: 'foundation', orgInfraAccountId: '222222222222',
    env: { account: '666666666666', region: 'us-west-2' } }));
  const t = target('MemberBaselineStack', 'baseline', 'deactivate');
  const next = reconcileTargets({ manifest: manifest(t), previousTemplates: { [t.key]: previous }, freshTemplates: {} })[0].template!;
  for (const resource of Object.values(next.Resources)) {
    if (resource.Type === 'AWS::IAM::Role') {
      expect(resource.Properties!.RoleName).toBe('OrgForgeMemberDeployRole');
      expect(JSON.stringify(resource.Properties!.AssumeRolePolicyDocument)).toContain('Deny');
    }
    if (resource.Type === 'AWS::IAM::Policy') expect(JSON.stringify(resource.Properties!.PolicyDocument)).not.toMatch(/"Allow"/);
  }
});

function repos(keys: string[]) {
  return template(new AppReposStack(app(), 'Repos', { projects: keys.map((key) => ({ key, repository: key })) }));
}
test('removing one source project preserves both repositories without changing the active repository', () => {
  const old = repos(['payments', 'analytics']); const fresh = repos(['payments']);
  const t = target('AppReposStack', 'source');
  const next = reconcileTargets({ manifest: manifest(t), previousTemplates: { [t.key]: old }, freshTemplates: { [t.key]: fresh } })[0].template!;
  const retained = Object.values(next.Resources).filter((r) => r.Type === 'AWS::CodeCommit::Repository');
  expect(retained).toHaveLength(2);
  const activeId = Object.keys(fresh.Resources).find((id) => fresh.Resources[id].Properties?.RepositoryName === 'payments')!;
  expect(next.Resources[activeId]).toEqual(fresh.Resources[activeId]);
});

test('inactive DNS ownership remains unchanged; never-created empty stacks are skipped and established stacks cannot be erased', () => {
  const dns = target('CentralDomainStack', 'dns', 'preserve');
  const zone: CfnTemplate = { Resources: { Zone: { Type: 'AWS::Route53::HostedZone', DeletionPolicy: 'Retain', Properties: { Name: 'example.com.' } } } };
  expect(reconcileTargets({ manifest: manifest(dns), previousTemplates: { [dns.key]: zone }, freshTemplates: {} })[0].template).toEqual(zone);
  const source = target('AppReposStack', 'source');
  expect(() => reconcileTargets({ manifest: manifest(source), previousTemplates: {}, freshTemplates: {} })).toThrow(/missing|synthes/i);
  expect(reconcileTargets({ manifest: manifest(source), previousTemplates: {}, freshTemplates: { [source.key]: { Resources: {} } } })[0].template).toBeUndefined();
  expect(() => reconcileTargets({ manifest: manifest(source), previousTemplates: { [source.key]: repos(['payments']) },
    freshTemplates: { [source.key]: { Resources: {} } } })).toThrow(/empty|erase|deactivat/i);
});
