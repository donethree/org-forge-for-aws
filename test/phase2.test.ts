import { expect, test } from 'vitest';
import { runPhase2 } from '../lib/pipeline/phase2.js';
import { nativePhase2Fixture } from './fixtures/native-phase2.js';
import { parseLiveContext } from '../lib/config/live-context.js';
import { projectStackName } from '../lib/config/names.js';
import { manifestTemplate } from '../lib/inventory/manifest.js';
import { defaultSynthStacks } from '../lib/pipeline/phase2-templates.js';
import { App } from 'aws-cdk-lib';

test('native-only phase2 ignores stale generated IDs, persists disposable context and applies the complete target manifest', async () => {
  const f = nativePhase2Fixture();
  const result = await runPhase2(f.deps, { config: f.config, previous: { ...f.context.generated, managementAccountId: '999999999999' }, extraManagementStacks: f.extraManagementStacks });
  expect(result.accountIds.orgInfra).toBe('222222222222');
  expect(result.accountIds.projects).toEqual({ payments: { beta: '666666666666' } });
  expect(f.writes).toContain('deploy:OrgForgeBillingStack');
  expect(f.writes).not.toContain('deploy:AppReposStack');
  expect(f.writes.some((w) => w.includes('ProjectPipeline'))).toBe(false);
  expect(f.writes).toContain('deploy:MemberBaselineStack');
  expect([...f.native.keys()].some((k) => k.includes('CDKToolkit') && k.includes('666666666666'))).toBe(false);
  expect(parseLiveContext(f.persisted.at(-1)).generated.managementAccountId).toBe('111111111111');
  expect(f.writes.at(-1)).toBe('verify');
});

test('phase2 keeps a registered OU-only legacy key and adds its first environment without replacing the OU', async () => {
  const f = nativePhase2Fixture(true);
  const key = 'legacy-key';
  const name = projectStackName(key);
  const stackKey = `management/111111111111/us-west-2/${name}`;
  const config = { ...f.config, projects: [...f.config.projects, {
    key, accessAlias: 'legacy', templateVersion: '1.0' as const, scps: [], environments: {},
  }] };
  const inventory = await f.loadNative();
  const { templateBody } = defaultSynthStacks(new App({ context: { '@aws-cdk/core:versionReporting': false } }),
    config, f.context.generated.ouIds).find(({ stackName }) => stackName === name)!;
  const template = JSON.parse(templateBody);
  const logicalOu = Object.keys(template.Resources)[0];
  const stackId = `arn:aws:cloudformation:us-west-2:111111111111:stack/${name}/native`;
  f.native.set(stackKey, { stackName: name, stackId, status: 'CREATE_COMPLETE', template,
    tags: { 'org-forge:installation': inventory.manifest.installation.installationId }, outputs: {}, physicalIds: { [logicalOu]: 'ou-fixture-legacy' } });
  f.root().template = manifestTemplate(f.root().template, { ...inventory.manifest,
    stacks: { ...inventory.manifest.stacks, [name]: { state: 'owned', accountKeys: [] } },
  });
  const run = (projects = config.projects) => runPhase2(f.deps, { config: { ...config, projects }, extraManagementStacks: f.extraManagementStacks });
  expect((await run()).accountIds.projects?.[key]).toBeUndefined();
  const withBeta = { ...config.projects.at(-1)!, environments: { beta: { enabled: true, accountName: 'legacy-beta', email: 'legacy-beta@example.com' } } };
  const result = await run([...f.config.projects, withBeta]);
  expect(result.accountIds.projects?.[key]).toEqual({ beta: '777777777777' });
  expect(f.native.get(stackKey)).toMatchObject({ stackId, physicalIds: { [logicalOu]: 'ou-fixture-legacy' } });
  expect((await f.loadNative()).manifest.stacks[name].accountKeys).toEqual(['project/legacy-key/beta']);
});

test('missing native or lifecycle wiring refuses before any deployment rather than using generated/Git fallback', async () => {
  const f = nativePhase2Fixture();
  await expect(runPhase2({ ...f.deps, loadInventory: undefined } as never, { config: f.config, previous: f.context.generated,
    extraManagementStacks: f.extraManagementStacks })).rejects.toThrow(/native|inventory|wiring/i);
  expect(f.writes).toEqual([]);
});

test('optional SCP failure or missing wiring blocks topology, ordinary policy deployment and access publication', async () => {
  const f = nativePhase2Fixture();
  f.config.projects[0].scps = ['identity.deny-iam-user-create'];
  const input = { config: f.config, extraManagementStacks: f.extraManagementStacks };
  await expect(runPhase2(f.deps, input)).rejects.toThrow(/SCP.*wiring/);
  await expect(runPhase2({ ...f.deps, async prepareScps() { throw new Error('SCP attachment drift'); },
    async publishVerifiedContext() { f.writes.push('publish'); } }, input)).rejects.toThrow(/attachment drift/);
  expect(f.writes).toEqual([]);
});

test('preflight failure and immutable identity changes refuse before native mutations', async () => {
  const f = nativePhase2Fixture();
  await expect(runPhase2({ ...f.deps, async preflight() { return { ok: false, failures: ['blocked'], warnings: [] }; } },
    { config: f.config, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow(/preflight/);
  const changed = structuredClone(f.config); changed.projects[0].environments.beta!.email = 'renamed@example.com';
  await expect(runPhase2(f.deps, { config: changed, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow(/immutable/);
  expect(f.writes).toEqual([]);
});

test('real ownership output decoding precedes delegated groups/member sets and both assignment-only stages', async () => {
  const f = nativePhase2Fixture(true);
  const result = await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  expect(result.identityCenter.permissionSetArns?.OrganizationAdmin).toMatch(/^arn:aws:sso:::permissionSet\//);
  const key = (name: string) => `deploy:${name}`;
  expect(f.writes.indexOf(key('OrgForgeAccessOwnershipStack'))).toBeLessThan(f.writes.indexOf(key('OrgForgeAccessStack')));
  expect(f.writes.indexOf(key('OrgForgeAccessStack'))).toBeLessThan(f.writes.indexOf(key('OrgForgeAccessMemberAssignmentsStack')));
  expect(f.writes.indexOf(key('OrgForgeAccessMemberAssignmentsStack'))).toBeLessThan(f.writes.indexOf(key('OrgForgeAccessAssignmentsStack')));
  const delegated = f.native.get('member/222222222222/us-west-2/OrgForgeAccessStack')!;
  expect(Object.values(delegated.template.Resources).some((r) => r.Type === 'AWS::SSO::PermissionSet' && r.Properties?.Name === 'OrganizationAdmin')).toBe(false);
});

test('identity disable deletes assignments, preserves original group/set identities and can reenable from native state', async () => {
  const f = nativePhase2Fixture(true);
  await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  const groupKey = 'member/222222222222/us-west-2/OrgForgeAccessStack';
  const oldGroups = structuredClone(f.native.get(groupKey)!.physicalIds);
  const disabled = structuredClone(f.config); disabled.identity.enabled = false;
  await runPhase2(f.deps, { config: disabled, extraManagementStacks: f.extraManagementStacks });
  expect(f.writes).toContain('wait:OrgForgeAccessAssignmentsStack');
  expect(f.writes).toContain('wait:OrgForgeAccessMemberAssignmentsStack');
  expect(f.native.get(groupKey)!.physicalIds).toEqual(oldGroups);
  await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  expect(f.native.get(groupKey)!.physicalIds).toEqual(oldGroups);
});

test('adopted external policy content is checked before any native change and attachments remain idempotent', async () => {
  const f = nativePhase2Fixture();
  const deps = { ...f.deps, async describePolicy() { return { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }; },
    attachmentOps: { async listTargets() { return []; }, async attachPolicy() { throw new Error('must not attach bad content'); } } };
  await expect(runPhase2(deps, { config: f.config, extraManagementStacks: f.extraManagementStacks, adoptedPolicyId: 'p-external' })).rejects.toThrow(/deny/);
  expect(f.writes).toEqual([]);
});

test('member deployment failures remain partial and cannot report successful readiness', async () => {
  const f = nativePhase2Fixture();
  await expect(runPhase2({ ...f.deps, deployment: { ...f.deps.deployment, async deployTarget() { throw new Error('member failed'); } } },
    { config: f.config, extraManagementStacks: f.extraManagementStacks })).rejects.toThrow(/member failed/);
  expect(f.writes).not.toContain('verify');
  expect(f.writes).toContain('deploy:OrgForgeBillingStack');
});

test('reenable after recorded assignment deletion uses native delete intent until its waiter finishes', async () => {
  const f = nativePhase2Fixture(true);
  await runPhase2(f.deps, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  const rootManifest = f.root().template.Metadata!.OrgForgeInventory as any;
  const target = rootManifest.targets.find((t: any) => t.stackName === 'OrgForgeAccessAssignmentsStack');
  target.action = 'delete';
  rootManifest.targetStates[target.key] = { state: 'deleting' };
  rootManifest.stacks[target.stackName] = { state: 'deleting', accountKeys: [] };
  f.native.get(target.key)!.status = 'DELETE_IN_PROGRESS';
  let waited = false;
  await runPhase2({ ...f.deps, deployment: { ...f.deps.deployment,
    async waitDeleted(t) { waited = true; f.native.delete(t.key); },
  } }, { config: f.config, extraManagementStacks: f.extraManagementStacks });
  expect(waited).toBe(true);
  expect((await f.loadNative()).manifest.targetStates?.[target.key]).toEqual({ state: 'owned' });
});
